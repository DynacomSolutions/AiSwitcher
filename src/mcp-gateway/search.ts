/** One upstream tool as the gateway shows it. `name` is the full name `<server>__<tool>`. */
export interface CatalogueTool {
  server: string;
  tool: string;
  name: string;
  description: string;
  inputSchema: unknown;
}

export const NAME_SEPARATOR = "__";
export const MAX_TOOL_NAME_CHARS = 256;

export const fullName = (server: string, tool: string): string => `${server}${NAME_SEPARATOR}${tool}`;

/** Bounds a tool or server name for safe display and bounded similarity computation. */
export function boundToolName(name: string, maxChars: number = MAX_TOOL_NAME_CHARS): string {
  if (name.length <= maxChars) return name;
  return maxChars > 3 ? `${name.slice(0, maxChars - 3)}...` : name.slice(0, maxChars);
}

/** Splits `<server>__<tool>` at the first separator. Server names never hold `__` (config.ts), tool names may. */
export function splitName(name: string): { server: string; tool: string } | undefined {
  const at = name.indexOf(NAME_SEPARATOR);
  if (at <= 0 || at + NAME_SEPARATOR.length >= name.length) return undefined;
  return { server: name.slice(0, at), tool: name.slice(at + NAME_SEPARATOR.length) };
}

const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);

const identifierTokens = (text: string): string[] =>
  text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** Space-optimised Levenshtein edit distance for short tool names (inputs capped at MAX_TOOL_NAME_CHARS). */
export function levenshteinDistance(a: string, b: string): number {
  const left = a.length > MAX_TOOL_NAME_CHARS ? a.slice(0, MAX_TOOL_NAME_CHARS) : a;
  const right = b.length > MAX_TOOL_NAME_CHARS ? b.slice(0, MAX_TOOL_NAME_CHARS) : b;
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let prev = new Array<number>(right.length + 1);
  let curr = new Array<number>(right.length + 1);
  for (let j = 0; j <= right.length; j++) prev[j] = j;
  for (let i = 1; i <= left.length; i++) {
    curr[0] = i;
    const ac = left.charCodeAt(i - 1);
    for (let j = 1; j <= right.length; j++) {
      const cost = ac === right.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[right.length]!;
}

function editSimilarity(a: string, b: string, minSimilarity = 0): number {
  const left = a.length > MAX_TOOL_NAME_CHARS ? a.slice(0, MAX_TOOL_NAME_CHARS) : a;
  const right = b.length > MAX_TOOL_NAME_CHARS ? b.slice(0, MAX_TOOL_NAME_CHARS) : b;
  const maxLen = Math.max(left.length, right.length);
  if (maxLen === 0) return 1;
  if (minSimilarity > 0 && Math.min(left.length, right.length) / maxLen < minSimilarity) return 0;
  return 1 - levenshteinDistance(left, right) / maxLen;
}

/**
 * Ranks the closest valid tools to an unknown or misspelled tool name by prefix, token, and edit similarity.
 * Prefers tools on the requested server when similarity is comparable, while still surfacing exact or near-exact
 * tool matches on other servers.
 */
export function suggestTools(
  tools: readonly CatalogueTool[],
  requestedName: string,
  opts: { server?: string; limit?: number } = {},
): CatalogueTool[] {
  const limit = opts.limit ?? 5;
  if (limit <= 0 || tools.length === 0) return [];
  const raw = requestedName.trim().slice(0, MAX_TOOL_NAME_CHARS).toLowerCase();
  const parsed = splitName(raw);
  const reqServer = (opts.server ?? parsed?.server ?? "").trim().slice(0, MAX_TOOL_NAME_CHARS).toLowerCase();
  const reqTool = ((parsed?.tool ?? raw).replace(/^_+|_+$/g, "") || raw).slice(0, MAX_TOOL_NAME_CHARS);
  const reqTokens = new Set(identifierTokens(reqTool));

  const scored = tools.map((t, i) => {
    const candServer = t.server.toLowerCase();
    const candTool = t.tool.toLowerCase();
    const sameServer = reqServer !== "" && candServer === reqServer;
    let score = 0;

    if (reqTool !== "") {
      // 1. Exact, prefix, and substring similarity on the tool name.
      if (candTool === reqTool) {
        score += 200;
      } else if (candTool.startsWith(reqTool) || reqTool.startsWith(candTool)) {
        const ratio = Math.min(candTool.length, reqTool.length) / Math.max(candTool.length, reqTool.length);
        score += Math.round(80 + 40 * ratio);
      } else {
        const prefixLen = commonPrefixLength(reqTool, candTool);
        if (prefixLen >= 3) score += Math.min(40, prefixLen * 5);
        if (candTool.includes(reqTool) || reqTool.includes(candTool)) score += 50;
      }

      // 2. Token overlap (exact tokens + prefix/stem overlap such as issue/issues).
      const candTokens = new Set(identifierTokens(candTool));
      let matchedTokens = 0;
      for (const rt of reqTokens) {
        if (candTokens.has(rt)) {
          score += 35;
          matchedTokens++;
        } else if (rt.length >= 3 && [...candTokens].some((ct) => ct.length >= 3 && (ct.startsWith(rt) || rt.startsWith(ct)))) {
          score += 20;
          matchedTokens++;
        }
      }
      if (matchedTokens > 0) {
        const unionSize = new Set([...reqTokens, ...candTokens]).size;
        score += Math.round(30 * (matchedTokens / Math.max(unionSize, 1)));
      }

      // 3. Edit similarity (catches typos such as crete_issue -> create_issue).
      const toolSim = editSimilarity(reqTool, candTool, 0.45);
      if (toolSim >= 0.45) {
        score += Math.round(toolSim * 90);
      }
    }

    // 4. Server name similarity (helps typos like momentos__get_issue -> momento__get_issue).
    if (sameServer && score > 0) {
      score += 25;
    } else if (reqServer !== "" && score > 0) {
      const serverSim = editSimilarity(reqServer, candServer, 0.5);
      if (serverSim >= 0.5) score += Math.round(serverSim * 40);
    }

    return { t, i, score, sameServer };
  });

  const matched = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || Number(b.sameServer) - Number(a.sameServer) || a.i - b.i)
    .slice(0, limit)
    .map((s) => s.t);

  if (matched.length > 0) return matched;
  if (reqServer !== "") {
    const onServer = tools.filter((t) => t.server.toLowerCase() === reqServer);
    if (onServer.length > 0) return onServer.slice(0, limit);
  }
  return [];
}

/**
 * Ranks tools for a free-text query, with no network and no model: an exact full or tool name first, then hits in the
 * name, then hits in the description. Ties keep the catalogue order. An empty query lists the catalogue in order.
 */
export function searchTools(tools: readonly CatalogueTool[], query: string, opts: { server?: string; limit: number }): CatalogueTool[] {
  const pool = opts.server ? tools.filter((t) => t.server === opts.server) : tools;
  const q = query.trim().toLowerCase();
  if (q === "") return pool.slice(0, opts.limit);
  const terms = words(q);
  const scored = pool.map((t, i) => {
    const name = t.name.toLowerCase();
    const nameWords = new Set(words(`${t.server} ${t.tool}`));
    const descWords = new Set(words(t.description));
    let score = 0;
    if (name === q || t.tool.toLowerCase() === q) score += 1000;
    else if (name.includes(q)) score += 100;
    for (const term of terms) {
      if (nameWords.has(term)) score += 20;
      else if ([...nameWords].some((w) => w.startsWith(term))) score += 10;
      if (descWords.has(term)) score += 4;
      else if ([...descWords].some((w) => w.startsWith(term))) score += 2;
    }
    return { t, i, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, opts.limit)
    .map((s) => s.t);
}
