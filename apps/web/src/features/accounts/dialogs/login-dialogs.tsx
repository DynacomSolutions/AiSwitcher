import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { flowIsLive, keepNewerByTimestamp, qk, useLoginFlowQuery } from "@/hooks/queries";
import { api } from "@/lib/api";
import type { LoginFlow, LoginFlowStatus } from "@/types/api";

export function flowStatusLabel(status: LoginFlowStatus): string {
  switch (status) {
    case "starting":
      return "Starting CLI login";
    case "waiting":
      return "Waiting for you";
    case "callback":
      return "Credentials received";
    case "completed":
      return "Logged in";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

function FlowStatusBadge({ status }: { status: LoginFlowStatus }) {
  switch (status) {
    case "starting":
      return <Badge variant="secondary">{flowStatusLabel(status)}</Badge>;
    case "waiting":
    case "callback":
      return <Badge variant="warning">{flowStatusLabel(status)}</Badge>;
    case "completed":
      return <Badge variant="success">{flowStatusLabel(status)}</Badge>;
    default:
      return <Badge variant="destructive">{flowStatusLabel(status)}</Badge>;
  }
}

/** Live view of one daemon-managed login flow: the CLI's own auth URL,
 * a paste box for redirect-code fallbacks, and cancel. Polls while the
 * flow can still move on its own. */
export function LoginFlowDialog({ flowId, onClose }: { flowId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [paste, setPaste] = useState("");
  const query = useLoginFlowQuery(flowId);
  const flow = query.data;
  const completedRef = useRef(false);

  // Reacting to async server state (the flow finishing while we poll) is
  // exactly a sync-with-external-system concern.
  useEffect(() => {
    if (flow?.status === "completed" && !completedRef.current) {
      completedRef.current = true;
      void qc.invalidateQueries({ queryKey: qk.auth });
      void qc.invalidateQueries({ queryKey: qk.authRefresh });
      void qc.invalidateQueries({ queryKey: qk.identities });
      if (flow.gateway?.outcome === "error") toast.error("Signed in, but the gateway could not take the new login", { description: flow.gateway.message });
      else if (flow.gateway?.outcome === "attention") toast.warning("Signed in", { description: flow.gateway.message });
      else toast.success("Logged in", { description: flow.gateway?.message ?? `${flow.toolName}/${flow.identity}` });
    }
  }, [flow, qc]);

  // Refresh immediately when GET /auth/callback completes in another tab.
  useEffect(() => {
    const onCallback = (data: unknown) => {
      if (!data || typeof data !== "object") return;
      const msg = data as { type?: unknown; flowId?: unknown };
      if (msg.type !== "ais-oauth-callback" || msg.flowId !== flowId) return;
      void qc.invalidateQueries({ queryKey: qk.loginFlow(flowId) });
      void qc.invalidateQueries({ queryKey: qk.auth });
      void qc.invalidateQueries({ queryKey: qk.authRefresh });
      void qc.invalidateQueries({ queryKey: qk.identities });
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      onCallback(event.data);
    };
    window.addEventListener("message", onMessage);
    let channel: BroadcastChannel | undefined;
    if (typeof BroadcastChannel === "function") {
      channel = new BroadcastChannel("ais-oauth-callback");
      channel.onmessage = (event) => onCallback(event.data);
    }
    return () => {
      window.removeEventListener("message", onMessage);
      channel?.close();
    };
  }, [flowId, qc]);

  const submitMutation = useMutation({
    mutationFn: (code: string) => api.submitLoginFlow(flowId, code),
    onSuccess: (updated) => {
      qc.setQueryData<LoginFlow>(qk.loginFlow(flowId), (current) => keepNewerByTimestamp(current, updated, (data) => data.updatedAt));
      setPaste("");
    },
    onError: (error) => toast.error("Could not submit", { description: error.message }),
  });

  const cancelMutation = useMutation({
    mutationFn: () => api.cancelLoginFlow(flowId),
    onSuccess: (updated) => {
      qc.setQueryData<LoginFlow>(qk.loginFlow(flowId), (current) => keepNewerByTimestamp(current, updated, (data) => data.updatedAt));
      void qc.invalidateQueries({ queryKey: qk.auth });
    },
    onError: (error) => toast.error("Could not cancel", { description: error.message }),
  });

  const live = flowIsLive(flow?.status);
  const finished = flow?.status === "completed" || flow?.status === "failed" || flow?.status === "cancelled";

  return (
    <Dialog open onOpenChange={(open) => !open && finished && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            Log in to {flow?.toolName ?? "..."}/{flow?.identity ?? "..."}
          </DialogTitle>
          <DialogDescription>
            {flow?.directCallback
              ? "Open the link to sign in. Your browser returns to AIS Console automatically. Manual paste stays below if you sign in on another device."
              : flow?.toolName === "gemini"
                ? "Google One AI (Antigravity) sign-in. Your browser is not on this machine, so open the link on any device that is, then paste the address it lands on."
                : flow?.mode === "oauth" && flow?.toolName === "claude"
                  ? "Claude OAuth sign-in. Open the link on any device, sign in, and paste the code shown on the redirect page."
                  : "The daemon is running this tool's own login flow. Your browser is not on this machine, so open the link on any device that is."}
          </DialogDescription>
        </DialogHeader>

        {query.isLoading || !flow ? (
          <div className="h-24 animate-pulse rounded-lg bg-muted" />
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <FlowStatusBadge status={flow.status} />
              {live ? (
                <span className="text-xs text-muted-foreground">polling every 1.5s...</span>
              ) : null}
            </div>

            {flow.authUrl ? (
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">Auth URL</Label>
                <a
                  href={flow.authUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-start gap-1.5 break-all rounded-lg border bg-muted/40 p-2.5 font-mono text-xs text-primary underline-offset-2 hover:underline"
                >
                  {flow.authUrl}
                  <ExternalLink aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                </a>
              </div>
            ) : null}

            {flow.deviceCode ? (
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">One-time code</Label>
                <p className="rounded-lg border bg-muted/40 px-2.5 py-2 font-mono text-base font-semibold tracking-widest">
                  {flow.deviceCode}
                </p>
              </div>
            ) : null}

            {flow.instruction && live ? (
              <p className="text-xs text-muted-foreground">{flow.instruction}</p>
            ) : null}

            {flow.acceptsPaste && live ? (
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const value = paste.trim();
                  if (value.length > 0 && !submitMutation.isPending) submitMutation.mutate(value);
                }}
              >
                <Input
                  className="font-mono text-xs"
                  placeholder={
                    flow.directCallback
                      ? "Fallback: paste the redirect URL or code here"
                      : flow.toolName === "codex" || flow.toolName === "gemini"
                        ? "Paste the full http://localhost address here"
                        : "Paste the code (or the full redirect URL) here"
                  }
                  value={paste}
                  onChange={(e) => setPaste(e.target.value)}
                  spellCheck={false}
                />
                <Button type="submit" disabled={!paste.trim() || submitMutation.isPending}>
                  Submit
                </Button>
              </form>
            ) : null}

            {flow.gateway ? (
              <p
                className={`break-words rounded-lg border p-2.5 text-xs ${
                  flow.gateway.outcome === "error"
                    ? "border-destructive/40 bg-destructive/10 text-destructive"
                    : flow.gateway.outcome === "attention"
                      ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                      : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                }`}
              >
                {flow.gateway.message}
              </p>
            ) : null}

            {flow.error ? (
              <p className="break-words rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive" role="alert">
                {flow.error}
                {flow.errorCode ? <span className="ml-1 font-mono text-caption opacity-70">({flow.errorCode})</span> : null}
              </p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {live ? (
            <Button
              variant="outline"
              disabled={cancelMutation.isPending}
              onClick={() => cancelMutation.mutate()}
            >
              <X aria-hidden />
              Cancel login
            </Button>
          ) : (
            <Button onClick={onClose}>Close</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The AWS region ids the form offers. Any other valid region id can still be typed. The server holds the same strict check. */
const BEDROCK_REGIONS = ["us-east-1", "us-west-2", "eu-west-1", "eu-central-1", "ap-southeast-1", "ap-northeast-1"];
const BEDROCK_REGION = /^[a-z]{2}-[a-z0-9-]+-\d$/;

/** Sets the AWS Bedrock API key and region of an identity. Write-only: the key is never shown again. */
export function BedrockKeyDialog({ identity, onClose }: { identity: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [apiKey, setApiKey] = useState("");
  const [region, setRegion] = useState("us-east-1");
  const validRegion = BEDROCK_REGION.test(region.trim());

  const mutation = useMutation({
    mutationFn: () => api.setBedrockKey(identity, apiKey.trim(), region.trim()),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.auth });
      toast.success("Bedrock API key saved", { description: `bedrock/${identity}` });
      onClose();
    },
    onError: (error) => toast.error("Could not save the key", { description: error.message }),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Set Bedrock API key</DialogTitle>
          <DialogDescription>
            Saves the Bedrock API key and AWS region of bedrock/{identity} in the gateway store. The key is
            never displayed again.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-2">
            <Label htmlFor="bedrock-key-input">API key</Label>
            <Input
              id="bedrock-key-input"
              type="password"
              autoComplete="new-password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="bedrock-region-input">AWS region</Label>
            <Input
              id="bedrock-region-input"
              className="font-mono text-xs"
              list="bedrock-regions"
              autoComplete="off"
              value={region}
              onChange={(e) => setRegion(e.target.value)}
            />
            <datalist id="bedrock-regions">
              {BEDROCK_REGIONS.map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
            {region && !validRegion ? <p className="text-xs text-destructive">Use an AWS region id such as us-east-1.</p> : null}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={apiKey.trim().length === 0 || !validRegion || mutation.isPending} onClick={() => mutation.mutate()}>
            Save key
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Sets the API key of a key-based identity: Z.ai (written into its crush.json), SubQ or Grok Build (an encrypted row of the gateway store). The value is write-only. */
export function ApiKeyDialog({ tool, identity, onClose }: { tool: "zai" | "subq" | "grokbuild"; identity: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [apiKey, setApiKey] = useState("");

  const mutation = useMutation({
    mutationFn: () => (tool === "subq" ? api.setSubqKey(identity, apiKey) : tool === "grokbuild" ? api.setGrokbuildKey(identity, apiKey.trim()) : api.setZaiKey(tool, identity, apiKey)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.auth });
      toast.success("API key updated", { description: `${tool}/${identity}` });
      onClose();
    },
    onError: (error) => toast.error("Could not write key", { description: error.message }),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Set API key</DialogTitle>
          <DialogDescription>
            {tool === "subq"
              ? `Stores the SubQ key of ${identity} encrypted in the gateway store. No file on this host changes.`
              : tool === "grokbuild"
                ? `Stores the Grok Build key of ${identity} encrypted in the gateway store. No file on this host changes.`
                : `Writes the provider key into ${tool}/${identity}'s own crush.json.`}{" "}
            The value is never displayed again.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="api-key-input">API key</Label>
          <Input
            id="api-key-input"
            type="password"
            autoComplete="new-password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={apiKey.trim().length === 0 || mutation.isPending} onClick={() => mutation.mutate()}>
            Save key
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
