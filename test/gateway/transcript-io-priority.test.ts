import { describe, expect, test } from "bun:test";
import { IOPRIO_IDLE_VALUE } from "../../src/gateway/transcripts/io-priority.ts";

describe("shipper IO priority", () => {
  test("asks for the idle class: class 3 shifted by 13, level 0", () => {
    expect(IOPRIO_IDLE_VALUE).toBe(3 << 13);
    expect(IOPRIO_IDLE_VALUE).toBe(24576);
  });
});
