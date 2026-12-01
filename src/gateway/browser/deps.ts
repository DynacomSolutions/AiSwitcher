import type { GatewayMetrics } from "../metrics.ts";
import type { GatewayStore } from "../store.ts";

export interface BrowserDeps {
  store: GatewayStore;
  now(): Date;
  metrics?: GatewayMetrics;
  /** Member accounts of a swap pool; undefined when no such pool exists. With `provider`, only that provider's registry counts. */
  browserPoolMembers?(pool: string, provider?: string): Promise<string[] | undefined>;
  /** The canonical name of an identity (alias resolved), or undefined when it does not exist. With `provider`, only that provider's registry counts. When absent, names are used as given. */
  browserIdentityExists?(identity: string, provider?: string): Promise<string | undefined>;
  /** Clean-up of the chats of a revoked binding (pods and records). With `before` (epoch ms) only chats made earlier. */
  onBindingRevoked?(binding: string, before?: number): Promise<void>;
  /** Closes the live extension socket of a revoked binding. */
  hub?: { revoke(binding: string): void; extensionVersion?(binding: string): string | undefined };
}

/** A DNS-1123 label, as for app names. */
export const BINDING_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
