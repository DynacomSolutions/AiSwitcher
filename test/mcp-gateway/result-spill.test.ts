import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Upstream } from "../../src/mcp-gateway/config.ts";
import {
  boundAndSpillResult,
  extensionForMimeType,
  resolveSpillDir,
  sanitizeSpillPrefix,
} from "../../src/mcp-gateway/result-spill.ts";
import { handleGatewayCall, MAX_RESULT_BYTES } from "../../src/mcp-gateway/server.ts";
import { DEFAULT_CONNECT_TIMEOUT_MS, UpstreamPool, type UpstreamClient } from "../../src/mcp-gateway/upstreams.ts";

const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
const up = (name: string): Upstream => ({ name, kind: "stdio", command: "x", args: [], env: [] });

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "ais-mcp-spill-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("result spill helpers", () => {
  test("resolveSpillDir uses AIS_MCP_GATEWAY_SPILL_DIR before ~/.ais/cache/mcp-gateway-spill", () => {
    const fakeHome = "/synthetic-home";
    expect(resolveSpillDir({ AIS_MCP_GATEWAY_SPILL_DIR: "/custom/spill" }, fakeHome)).toBe("/custom/spill");
    expect(resolveSpillDir({ AIS_MCP_GATEWAY_SPILL_DIR: "~/custom/spill" }, fakeHome)).toBe("/synthetic-home/custom/spill");
    expect(resolveSpillDir({}, fakeHome)).toBe("/synthetic-home/.ais/cache/mcp-gateway-spill");
  });

  test("extensionForMimeType uses strict allowlist and strips parameters", () => {
    expect(extensionForMimeType("image/png", "bin")).toBe("png");
    expect(extensionForMimeType("IMAGE/JPEG; charset=binary", "bin")).toBe("jpg");
    expect(extensionForMimeType("application/pdf", "bin")).toBe("pdf");
    expect(extensionForMimeType("image/../../../etc/passwd", "bin")).toBe("bin");
    expect(extensionForMimeType(undefined, "txt")).toBe("txt");
  });

  test("sanitizeSpillPrefix strips path separators and leading dots", () => {
    expect(sanitizeSpillPrefix("momento-get_question_attachment")).toBe("momento-get_question_attachment");
    expect(sanitizeSpillPrefix("../..//evil/name")).toBe("evil-name");
    expect(sanitizeSpillPrefix("...")).toBe("mcp");
  });
});

describe("boundAndSpillResult", () => {
  test("small inline image under maxBytes passes through untouched without writing to disk", async () => {
    const spillDir = join(makeTmp(), "spill");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const input: CallToolResult = {
      content: [{ type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" }],
    };
    const out = await boundAndSpillResult(input, { maxBytes: MAX_RESULT_BYTES, spillDir, label: "momento-get_question_attachment" });
    expect(out).toEqual(input);
    expect(existsSync(spillDir)).toBe(false);
  });

  test("oversized image is decoded and spilled with 0600 mode and .png extension, preserving sibling metadata", async () => {
    const spillDir = join(makeTmp(), "spill");
    const rawPng = Buffer.alloc(300 * 1024, 0xab);
    rawPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const input: CallToolResult = {
      content: [
        { type: "image", data: rawPng.toString("base64"), mimeType: "image/png" },
        { type: "text", text: JSON.stringify({ attachment_id: "att-1", filename: "ref.png" }) },
      ],
    };

    const out = await boundAndSpillResult(input, {
      maxBytes: MAX_RESULT_BYTES,
      spillDir,
      label: "momento-get_question_attachment",
    });

    expect(out.isError).toBeUndefined();
    expect(out.content).toHaveLength(2);
    const notice = out.content[0];
    expect(notice?.type).toBe("text");
    const noticeText = notice?.type === "text" ? notice.text : "";
    expect(noticeText).toContain("saved oversized image (image/png, 307200 bytes)");
    expect(noticeText).toContain("read_file");
    expect(noticeText).not.toContain("part(s) were cut");

    const match = noticeText.match(/to (\/[^\s—]+\.png)/);
    expect(match).not.toBeNull();
    const savedPath = match![1]!;
    expect(savedPath.startsWith(spillDir)).toBe(true);
    expect(lstatSync(savedPath).isSymbolicLink()).toBe(false);
    expect(statSync(savedPath).mode & 0o777).toBe(0o600);
    expect(statSync(spillDir).mode & 0o777).toBe(0o700);
    expect(readFileSync(savedPath)).toEqual(rawPng);

    // Sibling text metadata part after the oversized image is still preserved inline.
    expect(out.content[1]).toEqual({ type: "text", text: JSON.stringify({ attachment_id: "att-1", filename: "ref.png" }) });
  });

  test("oversized audio and embedded resource (blob and text) are spilled and credentials in URI are redacted", async () => {
    const spillDir = join(makeTmp(), "spill");
    const blobBytes = Buffer.alloc(4000, 0x2a);
    const textPayload = "line\n".repeat(1200);
    const input: CallToolResult = {
      content: [
        { type: "audio", data: blobBytes.toString("base64"), mimeType: "audio/mpeg" },
        {
          type: "resource",
          resource: {
            uri: "https://user:SYNTHETIC_FIXTURE_secret@example.test/doc.pdf",
            mimeType: "application/pdf",
            blob: blobBytes.toString("base64"),
          },
        },
        {
          type: "resource",
          resource: {
            uri: "momento://attachment/notes",
            mimeType: "text/markdown",
            text: textPayload,
          },
        },
      ],
    };

    const out = await boundAndSpillResult(input, { maxBytes: 2048, spillDir, label: "momento-res" });
    const fullText = textOf(out);
    expect(fullText).toContain("saved oversized audio (audio/mpeg, 4000 bytes)");
    expect(fullText).toContain("saved oversized resource (application/pdf, 4000 bytes");
    expect(fullText).toContain("saved oversized resource (text/markdown,");
    expect(fullText).not.toContain("SYNTHETIC_FIXTURE_secret");
    expect(fullText).not.toContain("part(s) were cut");

    const files = readdirSync(spillDir);
    expect(files.some((f) => f.endsWith(".mp3"))).toBe(true);
    expect(files.some((f) => f.endsWith(".pdf"))).toBe(true);
    expect(files.some((f) => f.endsWith(".md"))).toBe(true);
  });

  test("refuses symlinked spill directory (including trailing slash and symlinked parent) and falls back cleanly", async () => {
    const root = makeTmp();
    const realTarget = join(root, "real");
    mkdirSync(realTarget, { mode: 0o700 });
    const symlinkSpill = join(root, "spill-link");
    symlinkSync(realTarget, symlinkSpill);

    const rawPng = Buffer.alloc(4000, 0x11);
    for (const badDir of [symlinkSpill, `${symlinkSpill}/`, join(symlinkSpill, "sub")]) {
      const out = await boundAndSpillResult(
        { content: [{ type: "image", data: rawPng.toString("base64"), mimeType: "image/png" }] },
        { maxBytes: 1024, spillDir: badDir, label: "momento-img" },
      );
      const fullText = textOf(out);
      expect(fullText).toContain("1 part(s) were cut");
      expect(fullText).toContain("spill failed");
    }
    expect(readdirSync(realTarget)).toHaveLength(0);
  });

  test("tightens overly permissive existing spill directory to 0700 and normalizes relative spill paths to absolute", async () => {
    const root = makeTmp();
    const wideDir = join(root, "wide");
    mkdirSync(wideDir, { mode: 0o777 });
    chmodSync(wideDir, 0o777);

    const relDir = relative(process.cwd(), wideDir);
    const rawPng = Buffer.alloc(4000, 0x22);
    const out = await boundAndSpillResult(
      { content: [{ type: "image", data: rawPng.toString("base64"), mimeType: "image/png" }] },
      { maxBytes: 1024, spillDir: relDir, label: "momento-rel" },
    );
    const fullText = textOf(out);
    expect(fullText).toContain("saved oversized image");
    const match = fullText.match(/to ([^\s—]+\.png)/);
    expect(match).not.toBeNull();
    expect(isAbsolute(match![1]!)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(wideDir).mode & 0o777).toBe(0o700);
    }
  });

  test("oversized text with JSON-escaped newlines, quotes, and control chars stays <= maxBytes and still spills following image and structuredContent", async () => {
    const spillDir = join(makeTmp(), "spill");
    const rawPng = Buffer.alloc(300 * 1024, 0x44);
    rawPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const prettyJsonText = JSON.stringify(
      { items: Array.from({ length: 4000 }, (_, i) => ({ id: i, note: `line "quoted" \\ path\nnext\t\u0000` })) },
      null,
      2,
    );
    expect(Buffer.byteLength(prettyJsonText)).toBeGreaterThan(MAX_RESULT_BYTES);

    const out = await boundAndSpillResult(
      {
        content: [
          { type: "text", text: prettyJsonText },
          { type: "image", data: rawPng.toString("base64"), mimeType: "image/png" },
        ],
        structuredContent: { big: "z".repeat(4000) },
      },
      { maxBytes: MAX_RESULT_BYTES, spillDir, label: "momento-escaped" },
    );

    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const fullText = textOf(out);
    expect(fullText).toContain("saved oversized image (image/png, 307200 bytes)");
    expect(fullText).toContain("saved oversized resource (application/json,");
    const files = readdirSync(spillDir);
    expect(files.some((f) => f.endsWith(".png"))).toBe(true);
    expect(files.some((f) => f.endsWith(".json"))).toBe(true);
  });

  test("invalid base64 payload fails spill cleanly instead of writing an empty file", async () => {
    const spillDir = join(makeTmp(), "spill");
    const out = await boundAndSpillResult(
      { content: [{ type: "image", data: "!!!not-base64!!!".repeat(200), mimeType: "image/png" }] },
      { maxBytes: 1024, spillDir, label: "momento-bad-b64" },
    );
    const fullText = textOf(out);
    expect(fullText).toContain("1 part(s) were cut");
    expect(fullText).toContain("invalid base64 payload");
    expect(existsSync(spillDir)).toBe(false);
  });

  test("redacts sensitive query parameters in spilled resource URIs", async () => {
    const spillDir = join(makeTmp(), "spill");
    const blobBytes = Buffer.alloc(4000, 0x2b);
    const out = await boundAndSpillResult(
      {
        content: [
          {
            type: "resource",
            resource: {
              uri: "https://example.test/file.pdf?access_token=SYNTHETIC_FIXTURE_tok&page=2",
              mimeType: "application/pdf",
              blob: blobBytes.toString("base64"),
            },
          },
        ],
      },
      { maxBytes: 1024, spillDir, label: "momento-query" },
    );
    const fullText = textOf(out);
    expect(fullText).toContain("saved oversized resource");
    expect(fullText).not.toContain("SYNTHETIC_FIXTURE_tok");
    expect(fullText).toContain("page=2");
  });

  test("many oversized parts still respect maxBytes budget without unbounded spill notices", async () => {
    const spillDir = join(makeTmp(), "spill");
    const rawPng = Buffer.alloc(3000, 0x55);
    const b64 = rawPng.toString("base64");
    const content = Array.from({ length: 30 }, () => ({ type: "image" as const, data: b64, mimeType: "image/png" }));
    const out = await boundAndSpillResult({ content }, { maxBytes: 1500, spillDir, label: "momento-many" });
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(2000);
    expect(textOf(out)).toContain("part(s) were cut");
    // Unreferenced files must not be left behind for dropped parts.
    const savedMatches = textOf(out).match(/saved oversized image/g) ?? [];
    expect(readdirSync(spillDir)).toHaveLength(savedMatches.length);
  });

  test("huge text part before an oversized image still leaves budget to spill the image, and oversized structuredContent is spilled as JSON", async () => {
    const spillDir = join(makeTmp(), "spill");
    const rawPng = Buffer.alloc(4000, 0x33);
    const out = await boundAndSpillResult(
      {
        content: [
          { type: "text", text: "x".repeat(5000) },
          { type: "image", data: rawPng.toString("base64"), mimeType: "image/png" },
        ],
        structuredContent: { big: "y".repeat(4000) },
      },
      { maxBytes: 2500, spillDir, label: "momento-mixed" },
    );
    const fullText = textOf(out);
    expect(fullText).toContain("saved oversized image (image/png, 4000 bytes)");
    expect(fullText).toContain("saved oversized resource (application/json,");
    const files = readdirSync(spillDir);
    expect(files.some((f) => f.endsWith(".png"))).toBe(true);
    expect(files.some((f) => f.endsWith(".json"))).toBe(true);
  });

  test("handleGatewayCall spills >256 KiB Momento image via AIS_MCP_GATEWAY_SPILL_DIR", async () => {
    const spillDir = join(makeTmp(), "spill");
    const rawPng = Buffer.alloc(300 * 1024, 0xcd);
    rawPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const pool = new UpstreamPool(
      [up("momento")],
      async (): Promise<UpstreamClient> => ({
        listTools: async () => [{ name: "get_question_attachment", description: "Get attachment", inputSchema: { type: "object" } }],
        callTool: async () => ({
          content: [{ type: "image", data: rawPng.toString("base64"), mimeType: "image/png" }],
        }),
        onToolsChanged: () => {},
        close: async () => {},
      }),
      DEFAULT_CONNECT_TIMEOUT_MS,
    );

    const res = await handleGatewayCall(
      pool,
      "tool_call",
      { name: "momento__get_question_attachment", arguments: { attachment_id: "att-1" } },
      undefined,
      [],
      { ...process.env, AIS_MCP_GATEWAY_SPILL_DIR: spillDir },
    );
    expect(res.isError).toBeUndefined();
    const outText = textOf(res);
    expect(outText).toContain("saved oversized image (image/png, 307200 bytes)");
    expect(outText).not.toContain("part(s) were cut");
    const match = outText.match(/to (\/[^\s—]+\.png)/);
    expect(match).not.toBeNull();
    expect(readFileSync(match![1]!)).toEqual(rawPng);
  });
});
