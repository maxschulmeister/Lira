import { expect, test } from "bun:test";
import type { DesktopUpdateState } from "@lira/contracts/desktop-update";
import { updatePill } from "./update-pill";

const desktop = (change: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  enabled: true,
  status: "idle",
  currentVersion: "1.0.0",
  availableVersion: null,
  downloadedVersion: null,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  notAppliedVersion: null,
  userCheck: 0,
  ...change,
});

test("the desktop pill walks available, downloading, ready", () => {
  expect(updatePill(desktop({ status: "available", availableVersion: "1.1.0" }), undefined)).toEqual({ source: "desktop", step: "available", version: "1.1.0" });
  expect(updatePill(desktop({ status: "downloading", availableVersion: "1.1.0", downloadPercent: 41.6 }), undefined)).toEqual({
    source: "desktop",
    step: "downloading",
    version: "1.1.0",
    percent: 42,
  });
  expect(updatePill(desktop({ status: "downloaded", downloadedVersion: "1.1.0" }), undefined)).toEqual({ source: "desktop", step: "ready", version: "1.1.0" });
});

test("a failed download or install, or an update that did not apply, offers a retry", () => {
  expect(updatePill(desktop({ status: "error", errorContext: "download", availableVersion: "1.1.0", message: "Offline" }), undefined)).toMatchObject({ step: "failed", message: "Offline" });
  expect(updatePill(desktop({ status: "downloaded", errorContext: "install", downloadedVersion: "1.1.0" }), undefined)).toMatchObject({ step: "failed", version: "1.1.0" });
  expect(updatePill(desktop({ notAppliedVersion: "1.1.0" }), undefined)).toMatchObject({ step: "failed", version: "1.1.0" });
});

test("a failed check alone shows no pill; the server's update shows when the desktop has none", () => {
  expect(updatePill(desktop({ status: "error", errorContext: "check", message: "Offline" }), undefined)).toBeUndefined();
  expect(updatePill(desktop({ status: "up-to-date" }), { status: "available", currentVersion: "1.0.0", availableVersion: "1.1.0" })).toEqual({
    source: "server",
    step: "available",
    version: "1.1.0",
  });
  expect(updatePill(undefined, { status: "installing", currentVersion: "1.0.0", availableVersion: "1.1.0" })).toMatchObject({ step: "installing" });
  expect(updatePill(undefined, { status: "idle", currentVersion: "1.0.0" })).toBeUndefined();
});
