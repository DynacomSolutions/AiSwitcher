import { describe, expect, test } from "bun:test";
import { formatModelIdAsLabel, isRawModelLabel, normaliseModelDisplayLabel, resolveModelDisplayLabel, stripModelIdPrefix } from "../../src/identities/model-display-label.ts";

describe("stripModelIdPrefix", () => {
  test("strips leading route/provider prefixes and keeps bare IDs intact", () => {
    expect(stripModelIdPrefix("models/gemini-2-5-pro")).toBe("gemini-2-5-pro");
    expect(stripModelIdPrefix("gateway/claude-opus-5-6")).toBe("claude-opus-5-6");
    expect(stripModelIdPrefix("opencode-go/glm-5.3")).toBe("glm-5.3");
    expect(stripModelIdPrefix("claude-opus-5-6")).toBe("claude-opus-5-6");
  });
});

describe("isRawModelLabel", () => {
  test("detects missing, blank, exact-ID, and prefix-equivalent raw labels", () => {
    expect(isRawModelLabel(undefined, "claude-opus-5-6")).toBe(true);
    expect(isRawModelLabel("", "claude-opus-5-6")).toBe(true);
    expect(isRawModelLabel("   ", "claude-opus-5-6")).toBe(true);
    expect(isRawModelLabel("claude-opus-5-6", "claude-opus-5-6")).toBe(true);
    expect(isRawModelLabel("models/gemini-4-neon", "gemini-4-neon")).toBe(true);
    expect(isRawModelLabel("gemini-4-neon", "models/gemini-4-neon")).toBe(true);
    expect(isRawModelLabel("gateway/k3-256k", "k3-256k")).toBe(true);
  });

  test("treats formatted upstream names as non-raw", () => {
    expect(isRawModelLabel("Claude Opus 5.6", "claude-opus-5-6")).toBe(false);
    expect(isRawModelLabel("K3", "k3")).toBe(false);
    expect(isRawModelLabel("KEEP-B", "keep-b")).toBe(false);
    expect(isRawModelLabel("SubQ Savant (latest)", "subq-savant-latest")).toBe(false);
  });
});

describe("formatModelIdAsLabel", () => {
  test("normalises hyphenated numeric version pairs and release date suffixes", () => {
    expect(formatModelIdAsLabel("claude-opus-5-6")).toBe("Claude Opus 5.6");
    expect(formatModelIdAsLabel("claude-sonnet-5-6")).toBe("Claude Sonnet 5.6");
    expect(formatModelIdAsLabel("claude-opus-5-6-20261201")).toBe("Claude Opus 5.6");
    expect(formatModelIdAsLabel("claude-3-5-sonnet-20241022")).toBe("Claude 3.5 Sonnet");
    expect(formatModelIdAsLabel("models/gemini-2-5-pro")).toBe("Gemini 2.5 Pro");
  });

  test("handles GPT, GLM, Grok, Kimi, and generic size/code tokens", () => {
    expect(formatModelIdAsLabel("gpt-5.6-sol")).toBe("GPT-5.6 Sol");
    expect(formatModelIdAsLabel("gpt-5-mini")).toBe("GPT-5 Mini");
    expect(formatModelIdAsLabel("gpt-5")).toBe("GPT-5");
    expect(formatModelIdAsLabel("gpt-4o")).toBe("GPT-4o");
    expect(formatModelIdAsLabel("o3-mini")).toBe("O3 Mini");
    expect(formatModelIdAsLabel("glm-5.2")).toBe("GLM-5.2");
    expect(formatModelIdAsLabel("glm-4.7-flash")).toBe("GLM-4.7 Flash");
    expect(formatModelIdAsLabel("glm-4.6v")).toBe("GLM-4.6V");
    expect(formatModelIdAsLabel("grok-4.7-build")).toBe("Grok 4.7 Build");
    expect(formatModelIdAsLabel("grok-code-fast-1")).toBe("Grok Code Fast 1");
    expect(formatModelIdAsLabel("k3")).toBe("K3");
    expect(formatModelIdAsLabel("k3-256k")).toBe("K3 256K");
    expect(formatModelIdAsLabel("k3.1-pro")).toBe("K3.1 Pro");
    expect(formatModelIdAsLabel("qwen3.5-9b-abliterated")).toBe("Qwen3.5 9B Abliterated");
    expect(formatModelIdAsLabel("llama-3-70b-1m")).toBe("Llama 3 70B 1M");
  });

  test("strips leading route and Bedrock dot-vendor prefixes", () => {
    expect(formatModelIdAsLabel("gateway/claude-opus-5-6")).toBe("Claude Opus 5.6");
    expect(formatModelIdAsLabel("opencode-go/glm-5.3")).toBe("GLM-5.3");
    expect(formatModelIdAsLabel("openai.gpt-oss-120b")).toBe("GPT OSS 120B");
  });
});

describe("resolveModelDisplayLabel and normaliseModelDisplayLabel", () => {
  test("preserves human-readable upstream labels and falls back through candidates before normalising", () => {
    expect(normaliseModelDisplayLabel("claude-opus-5-6", "Claude Opus 5.6")).toBe("Claude Opus 5.6");
    expect(normaliseModelDisplayLabel("claude-opus-5-6", "claude-opus-5-6")).toBe("Claude Opus 5.6");
    expect(normaliseModelDisplayLabel("claude-opus-5-6")).toBe("Claude Opus 5.6");
    expect(resolveModelDisplayLabel("k3-256k", "k3-256k", "My Kimi 256K")).toBe("My Kimi 256K");
    expect(resolveModelDisplayLabel("k3-256k", undefined, "k3-256k")).toBe("K3 256K");
  });
});
