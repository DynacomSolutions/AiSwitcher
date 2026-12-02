/** The Usage page lines about sources. Pure. A real read failure and a design limit are two different things. */

/** One line for sources that could not be read. Empty when none failed. */
export function failedSourcesText(errorCount: number): string {
  if (errorCount <= 0) return "";
  return `${errorCount} usage ${errorCount === 1 ? "source" : "sources"} could not be read, so totals may be partial.`;
}

/** One line for sources with no per-day split. They are not a failure: their usage is in the totals of Sources, not in the day charts. */
export function noDaySplitText(noticeCount: number): string {
  if (noticeCount <= 0) return "";
  return `${noticeCount} ${noticeCount === 1 ? "source has" : "sources have"} no per-day split, so ${noticeCount === 1 ? "it is" : "they are"} not in these charts.`;
}

/** The names behind a notice list: "provider / identity", sorted, without repeats. */
export function noticeNames(notices: ReadonlyArray<{ provider: string; identity: string }>): string[] {
  return [...new Set(notices.map((n) => `${n.provider} / ${n.identity}`))].sort((a, b) => a.localeCompare(b));
}
