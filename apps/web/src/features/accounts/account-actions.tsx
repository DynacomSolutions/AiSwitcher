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
import type { Account } from "@/features/accounts/model";
import { qk, useLoginFlowsQuery } from "@/hooks/queries";
import { api, supportsFix } from "@/lib/api";
import { showTokenRefresh } from "@/lib/auth-list";
import { findActiveFlow, startOrResumeLogin } from "@/lib/login-resume";
import type { GeminiRoute, IdentityDto, ToolName } from "@/types/api";

/** Providers with a real sign-in flow. This stays independent of the current
 * auth probe so a healthy or temporarily unreadable login can be replaced. */
const REAUTHENTICATABLE_PROVIDERS = new Set(["claude", "codex", "grok", "kimi", "gemini", "pi", "opencode"]);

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
 * The login actions of one account: Reauthenticate, Refresh token, Set API key
 * and the host renewal. Reauthentication stays available while the identity is
 * active, regardless of the current auth probe state. A retired account offers none.
 */
export function LoginActions({ account, align = "start" }: { account: Account; align?: "start" | "end" }) {
  const qc = useQueryClient();
  const entry = account.auth?.entry ?? null;
  const row = account.auth;
  const [flowId, setFlowId] = useState<string | null>(null);
  const [keyDialog, setKeyDialog] = useState(false);
  const [bedrockDialog, setBedrockDialog] = useState(false);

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
  const canReauthenticate = supportsFix(entry, "login") || REAUTHENTICATABLE_PROVIDERS.has(account.provider);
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

  if (account.retired || (!entry && !row?.canRefreshHere && !(account.identity && REAUTHENTICATABLE_PROVIDERS.has(account.provider)))) return null;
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
  } else if (!account.retired && canReauthenticate && (account.identity !== null || entry !== null)) {
    if (account.provider === "gemini") {
      actions.push({
        key: "login-antigravity",
        node: (
          <Button key="login-antigravity" variant="outline" size="sm" disabled={login.isPending} onClick={() => login.mutate("antigravity")}>
            Reauthenticate (Antigravity)
          </Button>
        ),
      });
      actions.push({
        key: "login-ultra",
        node: (
          <Button key="login-ultra" variant="outline" size="sm" disabled={login.isPending} onClick={() => login.mutate("google-ai-plan")}>
            Reauthenticate (Google AI Ultra)
          </Button>
        ),
      });
    } else {
      actions.push({
        key: "login",
        node: (
          <Button key="login" variant="outline" size="sm" disabled={login.isPending} onClick={() => login.mutate(undefined)}>
            Reauthenticate
          </Button>
        ),
      });
    }
  }
  // A key-based identity: Z.ai writes it into its crush.json, SubQ and Grok Build store it as an encrypted row of the gateway store.
  const keyTool = entry && supportsFix(entry, "subq-key") ? "subq" : entry && supportsFix(entry, "grokbuild-key") ? "grokbuild" : entry && supportsFix(entry, "zai-key") ? "zai" : undefined;
  if (keyTool) {
    actions.push({ key: `${keyTool}-key`, node: <Button key={`${keyTool}-key`} variant="outline" size="sm" onClick={() => setKeyDialog(true)}>Set API key</Button> });
  }
  if (entry && supportsFix(entry, "bedrock-key")) {
    actions.push({ key: "bedrock-key", node: <Button key="bedrock-key" variant="outline" size="sm" onClick={() => setBedrockDialog(true)}>Set Bedrock API key</Button> });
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
      <div data-slot="login-actions" className={align === "end" ? "flex flex-wrap justify-end gap-1.5" : "flex flex-wrap justify-start gap-1.5"}>
        {actions.map((action) => action.node)}
      </div>
      {flowId ? <LoginFlowDialog flowId={flowId} onClose={() => { setFlowId(null); void qc.invalidateQueries({ queryKey: qk.loginFlows }); }} /> : null}
      {bedrockDialog ? <BedrockKeyDialog identity={account.name} onClose={() => setBedrockDialog(false)} /> : null}
      {keyDialog && keyTool ? <ApiKeyDialog tool={keyTool} identity={account.name} onClose={() => setKeyDialog(false)} /> : null}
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
