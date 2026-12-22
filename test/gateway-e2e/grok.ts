import { MAX_TOKENS, PROMPT, modelFor, verifyFailClosed403 } from "./common.ts";

// OAuth-backed Grok apps must reject raw non-CLI HTTP requests with 403 (no spoofed CLI version headers).
await verifyFailClosed403("grok", "/chat/completions", {
  model: modelFor("grok-code-fast-1"),
  max_tokens: MAX_TOKENS,
  messages: [{ role: "user", content: PROMPT }],
});
