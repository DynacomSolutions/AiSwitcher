const SHORT_POD_SLUG = /^t3-(?:h-)?/i;
const UNSAFE_LINK_SEGMENT = /[\s\x00-\x1f\x7f/?#]/;

function isLinkSafeSegment(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && !UNSAFE_LINK_SEGMENT.test(value);
}

/**
 * Injects canonical T3 `thread_key` and `thread_link` into `momento__ask_user_question` arguments.
 * Uses the raw canonical T3 thread ID (never a `t3h:` browser hash). Returns a shallow copy only when changed.
 */
export function enrichMomentoAskUserQuestionArgs(
  server: string,
  tool: string,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  if (server !== "momento" || tool !== "ask_user_question") return args;

  const canonicalThreadId = env.T3CODE_THREAD_ID?.trim() || env.T3CODE_ROOT_THREAD_ID?.trim() || undefined;
  const envId = env.T3CODE_ENVIRONMENT_ID?.trim() || undefined;

  const rawThreadKey = args.thread_key;
  const trimmedThreadKey = typeof rawThreadKey === "string" ? rawThreadKey.trim() : "";
  const shouldInjectThreadKey = trimmedThreadKey === "" || SHORT_POD_SLUG.test(trimmedThreadKey);
  const replaceThreadKey = shouldInjectThreadKey && canonicalThreadId !== undefined;

  const rawThreadLink = args.thread_link;
  const threadLinkMissing = rawThreadLink === undefined || rawThreadLink === null || (typeof rawThreadLink === "string" && rawThreadLink.trim() === "");

  const linkThreadId = replaceThreadKey
    ? canonicalThreadId
    : isLinkSafeSegment(trimmedThreadKey)
      ? trimmedThreadKey
      : canonicalThreadId;

  const nextThreadLink =
    threadLinkMissing && isLinkSafeSegment(envId) && isLinkSafeSegment(linkThreadId)
      ? `t3-thread://v2/${envId}/${linkThreadId}`
      : undefined;

  if (!replaceThreadKey && nextThreadLink === undefined) return args;

  return {
    ...args,
    ...(replaceThreadKey ? { thread_key: canonicalThreadId } : {}),
    ...(nextThreadLink !== undefined ? { thread_link: nextThreadLink } : {}),
  };
}
