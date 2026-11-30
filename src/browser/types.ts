// Shared with the Chrome extension: keep free of Node and Bun imports.
/**
 * What a binding serves. `provider` scopes it to the tokens of one provider (claude, codex, kimi ...): the same identity
 * name in two providers is two identities. A binding stored before this field existed has no provider and serves every
 * provider's token of its identity or pool, as it did then. Approve it again with a provider to scope it.
 */
export type BrowserTarget = { kind: "identity"; identity: string; provider?: string } | { kind: "pool"; pool: string; provider?: string };

/** The provider of an agent token stored before tokens were per provider. Claude was the only provider with its own token then. */
export const LEGACY_BROWSER_PROVIDER = "claude";

/** Who a browser agent token stands for: one identity of one provider. */
export interface BrowserAgent {
  provider: string;
  identity: string;
}

export interface BrowserBinding {
  name: string;
  target: BrowserTarget;
  profileLabel: string;
  state: "active" | "revoked";
  createdAt: string;
  lastSeenAt?: string;
  /** Version of the connected extension; live only (set by the gateway on listing, never stored). */
  extensionVersion?: string;
}

export interface BrowserPairing {
  code: string;
  profileLabel: string;
  createdAt: string;
  expiresAt: string;
  /** SHA-256 hex of the secret the extension polls with. */
  pollSecretHash: string;
  approvedBinding?: string;
}

export interface AgentTokenRecord {
  /** The provider the token was minted for. A row stored before this field existed reads as `claude`. */
  provider: string;
  identity: string;
  prefix: string;
  hash: string;
  createdAt: string;
  revokedAt?: string;
}
