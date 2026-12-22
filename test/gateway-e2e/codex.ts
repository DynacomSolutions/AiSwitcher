import { MAX_TOKENS, PROMPT, modelFor, verifyFailClosed403 } from "./common.ts";

// OAuth-backed Codex apps must reject raw non-CLI HTTP requests with 403.
await verifyFailClosed403("codex", "/responses", {
  model: modelFor("gpt-6-astra"),
  input: [{ role: "user", content: PROMPT }],
  store: false,
  stream: true,
  max_output_tokens: MAX_TOKENS,
});
