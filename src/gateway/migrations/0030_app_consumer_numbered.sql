-- Regroup keys that the 0029 rule left outside their app: a provider part with digits (e2e-claude2) and a key whose name holds
-- another provider name before its own (t3-claude-kimi-x). New rule, equal to consumerOf in src/gateway/types.ts: the name up to
-- the first "-<provider><digits?>" that ends the name or is followed by "-", where <provider> is ANY known provider name
-- (the gateway providers and the removed "ali"). A match at the start of the name is skipped, so the result is never empty.
-- Only a row whose stored consumer equals the OLD rule's result moves, so a consumer that an operator set by hand stays.
-- A rerun changes nothing: a moved row no longer equals the old result, and a row where both rules agree is set to its own value.
-- The runner sets lock_timeout before each migration; the table is small, so the single UPDATE holds its lock only briefly.

UPDATE gateway_apps
SET consumer = COALESCE(substring(name from '^(.+?)-(?:claude|codex|kimi|grok|zai|opencode|gemini|ali)[0-9]*(?:-|$)'), name)
WHERE consumer IS NOT NULL
  AND consumer = COALESCE(substring(name from '^(.+?)-' || provider || '(?:-|$)'), name)
  AND consumer IS DISTINCT FROM COALESCE(substring(name from '^(.+?)-(?:claude|codex|kimi|grok|zai|opencode|gemini|ali)[0-9]*(?:-|$)'), name);
