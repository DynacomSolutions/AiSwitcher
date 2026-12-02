import { expect, test } from "bun:test";
import { isAisLive, isLiveImageUser } from "../../src/shared/live-mode.ts";
import { assertConsoleUserAllowed } from "../../src/server/serve.ts";

test("live marker controls live mode and only blocks the effective live account console", () => {
  const missingMarker = () => false;
  const presentMarker = () => true;
  expect(isAisLive({}, missingMarker)).toBe(false);
  expect(isAisLive({}, presentMarker)).toBe(true);
  expect(isLiveImageUser({}, () => "live", missingMarker)).toBe(false);
  expect(isLiveImageUser({}, () => "agent", presentMarker)).toBe(false);
  expect(isLiveImageUser({}, () => "live", presentMarker)).toBe(true);
  expect(isLiveImageUser({ AIS_LIVE: "1" }, () => "live", missingMarker)).toBe(true);
  expect(() => assertConsoleUserAllowed({}, () => "live", presentMarker)).toThrow("disabled for the live image user");
  expect(() => assertConsoleUserAllowed({}, () => "agent", presentMarker)).not.toThrow();
});
