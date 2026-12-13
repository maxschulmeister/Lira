import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopUpdateState } from "@lira/contracts/desktop-update";
import { publishConfig, releaseDecision } from "../scripts/release-channel";
import { resolveMockFile, startMockUpdateServer } from "../../../scripts/mock-update-server";
import { initialUpdateState, notAppliedInstallVersion, onCheckFailure, onDownloadFailure, onUpdateAvailable } from "./update-machine";
import {
  createDesktopUpdates,
  describeUpdateError,
  UPDATE_INSTALL_RECORD_FILE,
  UPDATE_POLL_INTERVAL_MS,
  UPDATE_RETRY_DELAY_MS,
  UPDATE_STARTUP_DELAY_MS,
  type Updater,
} from "./updates";

/** A clock the test moves by hand. */
function fakeTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = next++;
        pending.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout: (id: unknown) => void pending.delete(id as number),
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }
      now = end;
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
    get now() {
      return now;
    },
  };
}

/** electron-updater as the module sees it: events plus scripted check/download results. */
function fakeUpdater(script: { offer?: string; checkError?: Error; downloadError?: Error }) {
  const listeners = new Map<string, ((...args: any[]) => void)[]>();
  const emit = (event: string, ...args: unknown[]) => listeners.get(event)?.forEach((fn) => fn(...args));
  const calls: string[] = [];
  const updater: Updater & { calls: string[]; emit: typeof emit; script: typeof script } = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    autoRunAppAfterInstall: true,
    allowPrerelease: true,
    allowDowngrade: true,
    channel: null,
    calls,
    emit,
    script,
    setFeedURL: (options) => void calls.push(`feed ${options.url}`),
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return updater;
    },
    async checkForUpdates() {
      calls.push("check");
      if (script.checkError) throw script.checkError;
      if (script.offer) emit("update-available", { version: script.offer });
      else emit("update-not-available", {});
      return {};
    },
    async downloadUpdate() {
      calls.push("download");
      if (script.downloadError) throw script.downloadError;
      emit("download-progress", { percent: 42.5 });
      emit("update-downloaded", { version: script.offer, downloadedFile: undefined });
      return [];
    },
    quitAndInstall: (silent, run) => void calls.push(`quitAndInstall ${silent} ${run}`),
  };
  return updater;
}

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "lira-updates-test-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(script: Parameters<typeof fakeUpdater>[0], options: { relaunch?: boolean; disabledReason?: string } = {}) {
  const clock = fakeTimers();
  const updater = fakeUpdater(script);
  const published: DesktopUpdateState[] = [];
  const events: string[] = [];
  let resume = () => {};
  const updates = createDesktopUpdates({
    currentVersion: "0.0.1",
    updater: options.disabledReason ? undefined : updater,
    disabledReason: options.disabledReason ?? null,
    feedUrl: "http://127.0.0.1:47999",
    relaunch: options.relaunch ?? false,
    stateDir: dir,
    publish: (state) => void published.push(state),
    prepareInstall: async () => void events.push("prepare"),
    recoverInstall: async () => void events.push("recover"),
    onResume: (listener) => void (resume = listener),
    timers: clock.timers,
  });
  updates.configure();
  return { clock, updater, published, events, updates, resume: () => resume() };
}

describe("desktop updates (T3 DesktopUpdates rules)", () => {
  test("configures electron-updater with nothing automatic, stable only, and the mock feed", () => {
    const { updater, updates } = setup({});
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.allowPrerelease).toBe(false);
    expect(updater.allowDowngrade).toBe(false);
    expect(updater.channel).toBe("latest");
    expect(updater.calls).toEqual(["feed http://127.0.0.1:47999"]);
    expect(updates.state.status).toBe("idle");
  });

  test("first check 15 s after launch, then hourly; a wake checks 15 s later", async () => {
    const { clock, updater, resume } = setup({});
    await clock.advance(UPDATE_STARTUP_DELAY_MS - 1);
    expect(updater.calls.filter((c) => c === "check")).toHaveLength(0);
    await clock.advance(1);
    expect(updater.calls.filter((c) => c === "check")).toHaveLength(1);
    await clock.advance(UPDATE_POLL_INTERVAL_MS - UPDATE_STARTUP_DELAY_MS);
    expect(updater.calls.filter((c) => c === "check")).toHaveLength(2);
    resume();
    resume();
    await clock.advance(UPDATE_STARTUP_DELAY_MS);
    expect(updater.calls.filter((c) => c === "check")).toHaveLength(3);
  });

  test("a failed background check is retried once, two minutes later", async () => {
    const { clock, updater, updates } = setup({ checkError: new Error("offline\nstack") });
    await clock.advance(UPDATE_STARTUP_DELAY_MS);
    expect(updates.state).toMatchObject({ status: "error", errorContext: "check", message: "offline", canRetry: true });
    await clock.advance(UPDATE_RETRY_DELAY_MS - 1);
    expect(updater.calls.filter((c) => c === "check")).toHaveLength(1);
    await clock.advance(1);
    expect(updater.calls.filter((c) => c === "check")).toHaveLength(2);
    await clock.advance(UPDATE_RETRY_DELAY_MS * 3);
    expect(updater.calls.filter((c) => c === "check")).toHaveLength(2);
  });

  test("a check offers; nothing downloads until asked; download refreshes, reports progress and completes", async () => {
    const { clock, updater, updates, published } = setup({ offer: "0.0.2" });
    await clock.advance(UPDATE_STARTUP_DELAY_MS + UPDATE_POLL_INTERVAL_MS * 2);
    expect(updates.state).toMatchObject({ status: "available", availableVersion: "0.0.2" });
    expect(updater.calls).not.toContain("download");
    const result = await updates.download();
    expect(result).toMatchObject({ accepted: true, completed: true });
    expect(updates.state).toMatchObject({ status: "downloaded", downloadedVersion: "0.0.2", downloadPercent: 100 });
    expect(published.map((s) => s.status)).toContain("downloading");
    expect(published.some((s) => s.downloadPercent === 42)).toBe(true);
    expect(updater.calls.slice(-2)).toEqual(["check", "download"]);
  });

  test("a 404 reads the same with or without statusCode (electron-updater's event drops it)", () => {
    expect(describeUpdateError(new Error('Cannot download "http://127.0.0.1/Lira-Test-0.0.2-arm64.zip", status 404: Not Found'))).toBe(
      "The update file is missing from the release (HTTP 404).",
    );
    expect(describeUpdateError(new Error("net::ERR_CONNECTION_REFUSED\n  at stack"))).toBe("net::ERR_CONNECTION_REFUSED");
    expect(describeUpdateError(new Error("Code signature at URL file:///x/ShipIt/update.1/Lira.app/ did not pass validation: code failed to satisfy specified code requirement(s)"))).toBe(
      "The downloaded update is not signed like this app, so it was not installed.",
    );
  });

  test("a missing artifact keeps the offer with a retry; the retry downloads", async () => {
    const { updater, updates } = setup({ offer: "0.0.2", downloadError: Object.assign(new Error("404 body"), { statusCode: 404 }) });
    await updates.check("user", true);
    expect(await updates.download()).toMatchObject({ accepted: true, completed: false });
    expect(updates.state).toMatchObject({ status: "available", errorContext: "download", canRetry: true });
    expect(updates.state.message).toBe("The update file is missing from the release (HTTP 404).");
    updater.script.downloadError = undefined;
    expect(await updates.download()).toMatchObject({ completed: true });
    expect(updates.state).toMatchObject({ status: "downloaded", errorContext: null, message: null });
  });

  test("install records the target, stops the server, then quits without relaunching an isolated run", async () => {
    const { updater, updates, events } = setup({ offer: "0.0.2" });
    await updates.check("user");
    await updates.download();
    expect(await updates.install()).toMatchObject({ accepted: true });
    expect(events).toEqual(["prepare"]);
    expect(updater.calls.at(-1)).toBe("quitAndInstall true false");
    expect(updater.autoRunAppAfterInstall).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, UPDATE_INSTALL_RECORD_FILE), "utf8"))).toEqual({ fromVersion: "0.0.1", targetVersion: "0.0.2" });
    // A second click while installing does nothing.
    expect(await updates.install()).toMatchObject({ accepted: false });
  });

  test("an installed app relaunches through Squirrel", async () => {
    const { updater, updates } = setup({ offer: "0.0.2" }, { relaunch: true });
    await updates.check("user");
    await updates.download();
    await updates.install();
    expect(updater.calls.at(-1)).toBe("quitAndInstall true true");
    expect(updater.autoRunAppAfterInstall).toBe(true);
  });

  test("an updater error during install recovers: server back, download kept, record gone", async () => {
    const { updater, updates, events } = setup({ offer: "0.0.2" });
    await updates.check("user");
    await updates.download();
    await updates.install();
    updater.emit("error", new Error("Code signature at URL did not pass validation"));
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["prepare", "recover"]);
    expect(updates.state).toMatchObject({ status: "downloaded", errorContext: "install", canRetry: true });
    expect(updates.state.message).toBe("The downloaded update is not signed like this app, so it was not installed.");
    expect(existsSync(join(dir, UPDATE_INSTALL_RECORD_FILE))).toBe(false);
    expect(await updates.install()).toMatchObject({ accepted: true });
  });

  test("a launch still on the old version after an install reports it did not apply", () => {
    writeFileSync(join(dir, UPDATE_INSTALL_RECORD_FILE), JSON.stringify({ fromVersion: "0.0.1", targetVersion: "0.0.2" }));
    const { updates } = setup({});
    expect(updates.state.notAppliedVersion).toBe("0.0.2");
    expect(existsSync(join(dir, UPDATE_INSTALL_RECORD_FILE))).toBe(true);
    expect(notAppliedInstallVersion({ fromVersion: "0.0.1", targetVersion: "0.0.2" }, "0.0.2")).toBeNull();
  });

  test("an applied install's record is removed on the new version", () => {
    writeFileSync(join(dir, UPDATE_INSTALL_RECORD_FILE), JSON.stringify({ fromVersion: "0.0.0", targetVersion: "0.0.1" }));
    const { updates } = setup({});
    expect(updates.state.notAppliedVersion).toBeNull();
    expect(existsSync(join(dir, UPDATE_INSTALL_RECORD_FILE))).toBe(false);
  });

  test("a disabled updater says why and answers user checks", async () => {
    const { updates, clock, published } = setup({}, { disabledReason: "Automatic updates are only available in packaged builds." });
    expect(updates.state).toMatchObject({ enabled: false, status: "disabled", message: "Automatic updates are only available in packaged builds." });
    await clock.advance(UPDATE_POLL_INTERVAL_MS);
    await updates.check("menu", true);
    expect(published.at(-1)?.userCheck).toBe(1);
  });

  test("stop cancels every pending check", async () => {
    const { updates, clock, updater } = setup({});
    updates.stop();
    await clock.advance(UPDATE_POLL_INTERVAL_MS * 3);
    expect(updater.calls.filter((c) => c === "check")).toHaveLength(0);
  });

  test("state machine: a failed check keeps an offer; a failed download keeps the offer", () => {
    const offered = onUpdateAvailable(initialUpdateState("0.0.1"), "0.0.2", "t");
    expect(onCheckFailure(offered, "offline", "t2")).toMatchObject({ status: "available", availableVersion: "0.0.2" });
    expect(onDownloadFailure(offered, "404")).toMatchObject({ status: "available", canRetry: true, errorContext: "download" });
  });
});

describe("release channel decision (T3 resolveDesktopUpdateChannel / isDesktopPreviewVersion)", () => {
  test("stable writes the latest feed offered to installed apps", () => {
    expect(releaseDecision("v0.2.0")).toMatchObject({ channel: "stable", tag: "v0.2.0", feedFile: "latest-mac.yml", offeredToInstalledApps: true, prerelease: false, draft: false });
    expect(publishConfig(releaseDecision("0.2.0"))).toEqual({ provider: "github", owner: "sairajchouhan", repo: "Lira", releaseType: "release" });
  });
  test("nightly is a prerelease on its own feed that installed (stable) apps never read", () => {
    expect(releaseDecision("0.2.0-nightly.20261209.4")).toMatchObject({ channel: "nightly", feedFile: "nightly-mac.yml", offeredToInstalledApps: false, prerelease: true, draft: false });
    expect(publishConfig(releaseDecision("0.2.0-nightly.20261209.4"))).toMatchObject({ channel: "nightly", releaseType: "prerelease" });
  });
  test("preview is a draft with no feed", () => {
    for (const version of ["0.2.0-preview.20261209.1", "0.2.0-pr.42"]) {
      expect(releaseDecision(version)).toMatchObject({ channel: "preview", feedFile: null, draft: true });
      expect(publishConfig(releaseDecision(version))).toBeNull();
    }
  });
  test("other prereleases and junk are refused", () => {
    for (const version of ["0.2.0-beta.1", "0.2", "latest", "0.2.0-nightly.2026.1"]) expect(() => releaseDecision(version)).toThrow();
  });
});

describe("mock update server (T3 scripts/mock-update-server.ts)", () => {
  test("serves files under its root only, with single byte ranges", async () => {
    const root = join(dir, "feed");
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "latest-mac.yml"), "version: 0.0.2\n");
    writeFileSync(join(dir, "secret.txt"), "no");
    writeFileSync(join(root, "sub", "a.zip"), "0123456789");
    expect(resolveMockFile(root, "/latest-mac.yml")).toBe(join(root, "latest-mac.yml"));
    for (const path of ["/../secret.txt", "/%2e%2e/secret.txt", "/sub", "/missing", "/a%00b"]) expect(resolveMockFile(root, path)).toBeUndefined();
    expect(() => startMockUpdateServer({ root, port: 4747 })).toThrow();
    const requests: string[] = [];
    const server = startMockUpdateServer({ root, log: (r) => void requests.push(`${r.status} ${r.path}`) });
    try {
      expect(await (await fetch(`${server.url}/latest-mac.yml`)).text()).toBe("version: 0.0.2\n");
      const partial = await fetch(`${server.url}/sub/a.zip`, { headers: { Range: "bytes=2-4" } });
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toBe("bytes 2-4/10");
      expect(await partial.text()).toBe("234");
      expect((await fetch(`${server.url}/sub/a.zip`, { headers: { Range: "bytes=20-" } })).status).toBe(416);
      expect((await fetch(`${server.url}/../secret.txt`)).status).toBe(404);
      expect(requests[0]).toBe("200 /latest-mac.yml");
    } finally {
      server.stop();
    }
  });
});
