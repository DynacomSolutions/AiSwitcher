import { renderUnicodeCompact } from "uqr";

/**
 * A QR code as text, two module rows per line with half-block characters (U+2580 and U+2584). The default draws light modules
 * as filled blocks, which is the right look on a dark terminal; `invert` flips it for a light terminal. A 2-module quiet zone
 * surrounds the code. Error correction is level L: the pairing text is up to 512 bytes and a screen shows it at close range.
 */
export function renderQr(text: string, opts: { invert?: boolean } = {}): string {
  return renderUnicodeCompact(text, { ecc: "L", border: 2, ...(opts.invert ? { invert: true } : {}) });
}
