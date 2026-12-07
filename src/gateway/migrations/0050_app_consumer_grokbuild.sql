-- Grok Build joins the gateway providers, so a key name that holds "-grokbuild" splits at it. Same rule as 0035 and consumerOf in
-- src/gateway/types.ts, with "grokbuild" added to the provider list. Only a row whose stored consumer equals the 0035 rule's result moves,
-- so a consumer that an operator set by hand stays. A rerun changes nothing.

UPDATE gateway_apps
SET consumer = COALESCE(substring(name from '^(.+?)-(?:claude|codex|kimi|grok|zai|opencode|gemini|subq|bedrock|grokbuild|ali)[0-9]*(?:-|$)'), name)
WHERE consumer IS NOT NULL
  AND consumer = COALESCE(substring(name from '^(.+?)-(?:claude|codex|kimi|grok|zai|opencode|gemini|subq|bedrock|ali)[0-9]*(?:-|$)'), name)
  AND consumer IS DISTINCT FROM COALESCE(substring(name from '^(.+?)-(?:claude|codex|kimi|grok|zai|opencode|gemini|subq|bedrock|grokbuild|ali)[0-9]*(?:-|$)'), name);
