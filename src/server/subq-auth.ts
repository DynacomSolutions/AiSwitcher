import { loadRegistryFor } from "../gateway/credentials.ts";
import { memberStoreRoot } from "../identities/gateway-members.ts";
import { isRetired } from "../identities/retired.ts";
import { readSubqKey, subqKeyFingerprint, SUBQ_PROVIDER } from "../identities/subq-key.ts";
import type { AuthEntryDto } from "./types.ts";

/**
 * Auth page rows of SubQ: one per live identity of the SubQ account registry, "ok" when this process's copy of the member store holds
 * its API key and "missing" when it does not (the card then offers "Set API key"). A key is a static credential, so there is no
 * expiry and nothing to refresh. The detail names the key by fingerprint only. Retired identities are not listed.
 * The status comes from the member-store copy of this process, which is as current as the store sync that brings it here.
 */
export async function subqAuthEntries(root: string = memberStoreRoot(), registryPath?: string): Promise<AuthEntryDto[]> {
  const file = await loadRegistryFor(SUBQ_PROVIDER, root, registryPath ? [registryPath] : undefined);
  const entries: AuthEntryDto[] = [];
  for (const identity of file.identities) {
    if (isRetired(identity)) continue;
    const key = await readSubqKey(identity.name, root).catch(() => undefined);
    entries.push(
      key
        ? { toolName: SUBQ_PROVIDER, identity: identity.name, kind: "apikey", state: "ok", detail: `SubQ API key stored (${subqKeyFingerprint(key)})`, fixable: ["subq-key"] }
        : { toolName: SUBQ_PROVIDER, identity: identity.name, kind: "apikey", state: "missing", detail: "no SubQ API key yet: set it to let the gateway use this account", fixable: ["subq-key"] },
    );
  }
  return entries.sort((a, b) => a.identity.localeCompare(b.identity));
}
