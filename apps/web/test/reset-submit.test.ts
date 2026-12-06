import { describe, expect, test } from "bun:test";
import { createResetSubmit } from "../src/lib/reset-submit.ts";

describe("reset dialog one-press guard", () => {
  test("a second press while one is in flight sends nothing", () => {
    const submit = createResetSubmit(() => "id-1");
    expect(submit.begin()).toBe("id-1");
    expect(submit.begin()).toBeNull();
  });

  test("after a failed press the button is free again and the retry sends the SAME request ID", () => {
    let made = 0;
    const submit = createResetSubmit(() => `id-${++made}`);
    const first = submit.begin();
    expect(submit.blocked).toBe(true);
    submit.fail(); // the 503 "refresh lock busy" answer
    expect(submit.blocked).toBe(false);
    expect(submit.begin()).toBe(first);
    expect(made).toBe(1);
  });
});
