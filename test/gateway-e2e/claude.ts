import { MAX_TOKENS, PROMPT, modelFor, verifyFailClosed403 } from "./common.ts";

// OAuth-backed Claude apps must reject raw non-CLI HTTP requests with 403 (zero identity spoofing).
await verifyFailClosed403(
  "claude",
  "/v1/messages",
  {
    model: modelFor("claude-haiku-4-5"),
    max_tokens: MAX_TOKENS,
    messages: [{ role: "user", content: PROMPT }],
  },
  "x-api-key",
);
