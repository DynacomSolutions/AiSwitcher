/** One upstream tool as the gateway shows it. `name` is the full name `<server>__<tool>`. */
export interface CatalogueTool {
  server: string;
  tool: string;
  name: string;
  description: string;
  inputSchema: unknown;
}

export const NAME_SEPARATOR = "__";

export const fullName = (server: string, tool: string): string => `${server}${NAME_SEPARATOR}${tool}`;

/** Splits `<server>__<tool>` at the first separator. Server names never hold `__` (config.ts), tool names may. */
export function splitName(name: string): { server: string; tool: string } | undefined {
  const at = name.indexOf(NAME_SEPARATOR);
  if (at <= 0 || at + NAME_SEPARATOR.length >= name.length) return undefined;
  return { server: name.slice(0, at), tool: name.slice(at + NAME_SEPARATOR.length) };
}

const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);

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
