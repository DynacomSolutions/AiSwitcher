import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Ellipsis } from "lucide-react";
import type * as React from "react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  DeleteIdentityDialog, EditIdentityDialog, PatternsDialog, RetireIdentityDialog, type IdentityRef,
} from "@/features/accounts/dialogs/identity-dialogs";
import { ApiKeyDialog, BedrockKeyDialog, LoginFlowDialog } from "@/features/accounts/dialogs/login-dialogs";
import { reauthenticationMethod, type Account } from "@/features/accounts/model";
import { qk, useLoginFlowsQuery } from "@/hooks/queries";
import { api, supportsFix } from "@/lib/api";
import { showTokenRefresh } from "@/lib/auth-list";
import { findActiveFlow, startOrResumeLogin } from "@/lib/login-resume";
import type { GeminiRoute, IdentityDto, ToolName } from "@/types/api";

/** Starts a managed or terminal login for one account and reports what happened. */
function useStartLogin(tool: string, identity: string, onFlow: (flowId: string) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (route?: GeminiRoute) => startOrResumeLogin(api, tool, identity, route),
    onSuccess: (result) => {
      if (result.kind === "managed") {
        onFlow(result.flow.flowId);
        void qc.invalidateQueries({ queryKey: qk.loginFlows });
      } else if (result.spawned) {
        toast.success("Login launched in a new terminal window", { description: result.command });
      } else {
        toast.info("Run this command in a terminal to log in", { description: result.command });
      }
    },
    onError: (error) => toast.error("Login failed", { description: error.message }),
  });
}

/**
 * Each account can replace its login or API key independently of the status probe.
 * Token refresh and host renewal still depend on the capabilities the server reports.
 */
export function LoginActions({ account, align = "start" }: { account: Account; align?: "start" | "end" }) {
  const qc = useQueryClient();
  const entry = account.auth?.entry ?? null;
  const row = account.auth;
  const [flowId, setFlowId] = useState<string | null>(null);
  const [keyDialog, setKeyDialog] = useState(false);

  const refreshToken = useMutation({
    mutationFn: (identity: string) => api.refreshKimiToken(identity),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.auth });
      toast.success("Quota read", { description: `${account.provider}/${account.name}: the token renews only when it had expired` });
    },
    onError: (error) => toast.error("Quota read failed", { description: error.message }),
  });
  const login = useStartLogin(account.provider, account.name, setFlowId);
  const flowsQuery = useLoginFlowsQuery();
  const activeFlow = findActiveFlow(flowsQuery.data?.flows, account.provider, account.name);
  const method = reauthenticationMethod(account.provider);
  const hostRenewal = useMutation({
    mutationFn: () => api.refreshCredential(account.provider, account.name),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: qk.authRefresh });
      if (result.ok) toast.success("Credential refreshed", { description: account.key });
      else toast.warning("Refresh did not write cookies", { description: account.key });
    },
    onError: (error) => toast.error("Refresh failed", { description: error.message }),
  });
  const running = row?.renewal?.host?.running ?? false;

  if (account.retired || account.state === "gateway" || row?.renewal?.renewer === "pool" || (!account.identity && !row)) return null;
  const actions: { key: string; node: React.ReactNode }[] = [];
  if (entry && row && showTokenRefresh(row) && supportsFix(entry, "refresh")) {
    actions.push({ key: "refresh", node: (
      <Button key="refresh" variant="outline" size="sm" disabled={refreshToken.isPending}
        title="Read the quota now. This renews the token only when it has expired. It does not force a refresh."
        onClick={() => refreshToken.mutate(account.name)}>Refresh token</Button>) });
  }
  if (activeFlow) {
    actions.push({ key: "resume-login", node: (
      <Button key="resume-login" variant="outline" size="sm" title="A sign-in for this account is already running. Open it to see the link and the code box, or to cancel it."
        onClick={() => setFlowId(activeFlow.flowId)}>Resume sign-in</Button>) });
  } else if (method === "gemini") {
    for (const [route, label] of [["antigravity", "Antigravity"], ["google-ai-plan", "Google AI Ultra"]] as const) {
      actions.push({ key: route, node: (
        <Button key={route} variant="outline" size="sm" className="h-auto min-h-8 max-w-full whitespace-normal"
          disabled={login.isPending} onClick={() => login.mutate(route)}>
          Reauthenticate ({label})
        </Button>) });
    }
  } else if (method) {
    const loginFlow = method === "login";
    actions.push({ key: method, node: (
      <Button key={method} variant="outline" size="sm" disabled={login.isPending}
        title={loginFlow ? undefined : method === "bedrock" ? "Set Bedrock API key and region" : "Set API key"}
        onClick={() => loginFlow ? login.mutate(undefined) : setKeyDialog(true)}>Reauthenticate</Button>) });
  }
  for (const fix of entry?.fixable.filter((f) => !["refresh", "login", "zai-key", "subq-key", "bedrock-key", "grokbuild-key"].includes(f.toLowerCase())) ?? []) {
    actions.push({ key: fix, node: <Button key={fix} variant="outline" size="sm" disabled title="No automated fix in the console">{fix}</Button> });
  }
  if (row?.canRefreshHere) {
    actions.push({ key: "host", node: (
      <Button key="host" variant="outline" size="sm" title="Run the renewal pass of this host for this login now" disabled={hostRenewal.isPending || running} onClick={() => hostRenewal.mutate()}>
        {running || hostRenewal.isPending ? "Renewing…" : "Run host renewal"}
      </Button>) });
  }
  if (actions.length === 0) return null;
  return (
    <>
      <div data-slot="login-actions" className={align === "end" ? "ml-auto flex min-w-0 flex-wrap justify-end gap-1.5" : "flex flex-wrap justify-start gap-1.5"}>
        {actions.map((action) => action.node)}
      </div>
      {flowId ? <LoginFlowDialog flowId={flowId} onClose={() => { setFlowId(null); void qc.invalidateQueries({ queryKey: qk.loginFlows }); }} /> : null}
      {keyDialog && method === "bedrock" ? <BedrockKeyDialog identity={account.name} onClose={() => setKeyDialog(false)} /> : null}
      {keyDialog && (method === "zai" || method === "subq" || method === "grokbuild") ? (
        <ApiKeyDialog tool={method} identity={account.name} onClose={() => setKeyDialog(false)} />
      ) : null}
    </>
  );
}

/**
 * The management menu of one account: edit, directory patterns, aliases, retire and delete.
 * Gateway-only accounts (with an identity row) can edit details, retire/unretire and delete;
 * directory patterns and aliases apply to wrapped tools only.
 */
export type MenuTarget = Pick<Account, "provider" | "name" | "identity" | "wrapped" | "readOnly">;

export function AccountMenu({ account }: { account: MenuTarget }) {
  const qc = useQueryClient();
  const identity = account.identity;
  const wrapped = account.wrapped && !account.readOnly;
  const [editing, setEditing] = useState<IdentityRef | null>(null);
  const [managing, setManaging] = useState<{ ref: IdentityRef; kind: "directories" | "aliases" } | null>(null);
  const [deleting, setDeleting] = useState<IdentityRef | null>(null);
  const [retiring, setRetiring] = useState<IdentityRef | null>(null);
  const tool = account.provider as ToolName;
  const unretire = useMutation({
    mutationFn: (target: IdentityDto) => api.unretireIdentity(tool, target.name),
    onSuccess: (_data, target) => {
      void qc.invalidateQueries({ queryKey: qk.identities });
      toast.success("Identity unretired", { description: `${tool}/${target.name}: log in again to use it.` });
    },
    onError: (error) => toast.error("Unretire failed", { description: error.message }),
  });
  if (!identity) return null;
  const ref: IdentityRef = { tool, identity };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" className="size-8 md:size-7" aria-label={`Actions for ${account.name}`}>
            <Ellipsis aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setEditing(ref)}>Edit details</DropdownMenuItem>
          {wrapped ? (
            <>
              <DropdownMenuItem onSelect={() => setManaging({ ref, kind: "directories" })}>Directory patterns...</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setManaging({ ref, kind: "aliases" })}>Aliases...</DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuSeparator />
          {ref.identity.retired ? (
            <DropdownMenuItem onSelect={() => unretire.mutate(ref.identity)}>Unretire</DropdownMenuItem>
          ) : (
            <DropdownMenuItem variant="destructive" onSelect={() => setRetiring(ref)}>Retire identity...</DropdownMenuItem>
          )}
          <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(ref)}>Delete identity...</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {editing ? <EditIdentityDialog tool={editing.tool} identity={editing.identity} onClose={() => setEditing(null)} /> : null}
      {managing ? (
        <PatternsDialog tool={managing.ref.tool} identity={managing.ref.identity} kind={managing.kind} onClose={() => setManaging(null)} />
      ) : null}
      {retiring ? <RetireIdentityDialog target={retiring} onClose={() => setRetiring(null)} /> : null}
      {deleting ? <DeleteIdentityDialog target={deleting} onClose={() => setDeleting(null)} /> : null}
    </>
  );
}
