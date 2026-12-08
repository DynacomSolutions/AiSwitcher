function currentPageProtocol(): string {
  const win = (globalThis as { window?: { location?: { protocol?: string } } }).window;
  return win?.location?.protocol ?? "";
}

/**
 * Refuses insecure `http:` or `ws:` URLs when the console runs over `https:`.
 * An insecure subresource or socket on an HTTPS PWA triggers a mixed-content
 * security downgrade and can latch the Android Chrome Custom Tab toolbar.
 */
export function assertSecureUrl(
  url: string,
  kind: string,
  pageProtocol: string = currentPageProtocol(),
): string {
  if (pageProtocol !== "https:") return url;
  const trimmed = url.trim();
  if (!trimmed) return url;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://localhost");
  } catch {
    throw new Error(`Invalid ${kind} URL: "${trimmed}"`);
  }
  if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
    throw new Error(
      `Refused insecure ${parsed.protocol} ${kind} URL on an HTTPS page. Use https: or wss: instead.`,
    );
  }
  return url;
}
