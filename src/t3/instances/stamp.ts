import { createHash } from "node:crypto";

/**
 * T3 redacts a sensitive env value after it reads it (`value: ""`, `valueRedacted: true`). The sync keeps a short hash of the app token
 * in `<instance folder>/.gateway-token-sha`, so a redacted entry counts as the current token only while that hash matches. The audit
 * uses the same hash to prove a redacted entry (it never sees the value).
 */
export const TOKEN_STAMP_FILE = ".gateway-token-sha";
export const tokenStamp = (token: string): string => createHash("sha256").update(token).digest("hex").slice(0, 16);
