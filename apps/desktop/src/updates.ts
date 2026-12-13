// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/updates/DesktopUpdates.ts
/**
 * The desktop updater: electron-updater behind an explicit state machine, with T3's rules. Nothing downloads or installs
 * on its own (autoDownload and autoInstallOnAppQuit are off): a check offers a version, the user starts the download, and
 * the user confirms the restart that installs it. Checks run 15 s after launch, every hour, 15 s after the Mac wakes,
 * and a failed background check is retried once two minutes later. Main supplies how to stop and restart its server
 * around an install; an install that does not go through restarts it and keeps the download for another try.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DesktopUpdateActionResult, DesktopUpdateState, DesktopUpdateStatus } from "@lira/contracts/desktop-update";
import {
  initialUpdateState,
  isOffered,
  notAppliedInstallVersion,
  onCheckFailure,
  onCheckStart,
  onDownloadComplete,
  onDownloadFailure,
  onDownloadLost,
  onDownloadProgress,
  onDownloadStart,
  onInstallFailure,
  onNoUpdate,
  onUpdateAvailable,
  progressWorthSending,
  type UpdateInstallRecord,
} from "./update-machine";

export const UPDATE_STARTUP_DELAY_MS = 15_000;
export const UPDATE_POLL_INTERVAL_MS = 60 * 60_000;
export const UPDATE_RETRY_DELAY_MS = 2 * 60_000;
/** How long an action waits for a check in progress before giving up (T3 UPDATE_CHECK_WAIT). */
export const UPDATE_CHECK_WAIT_MS = 90_000;
/** Squirrel.Mac fetches, unpacks and verifies the download before it quits the app; past this the install failed. */
export const UPDATE_INSTALL_TIMEOUT_MS = 2 * 60_000;
export const UPDATE_INSTALL_RECORD_FILE = "desktop-update-install.json";

/** The part of electron-updater's AppUpdater this uses. */
export type Updater = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  autoRunAppAfterInstall: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  channel: string | null;
  setFeedURL(options: { provider: "generic"; url: string }): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
};

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type UpdatesOptions = {
  currentVersion: string;
  /** Undefined turns updates off; `disabledReason` says why. */
  updater: Updater | undefined;
  disabledReason: string | null;
  /** A generic feed replacing the packaged one (the local mock). */
  feedUrl?: string;
  /** Whether Squirrel opens the app again after installing; an isolated run quits instead (its env would be lost). */
  relaunch: boolean;
  /** Where the install record lives (Electron user data). */
  stateDir: string;
  publish(state: DesktopUpdateState): void;
  /** Stops what the old bundle runs (the owned server) before Squirrel replaces it. */
  prepareInstall(): Promise<void>;
  /** Undoes prepareInstall after an install that did not go through. */
  recoverInstall(): Promise<void>;
  onResume?(listener: () => void): void;
  log?(message: string): void;
  timers?: Timers;
  now?(): Date;
};

type Action = "check" | "download" | "install";

const refused = (state: DesktopUpdateState): DesktopUpdateActionResult => ({ accepted: false, completed: false, state });

/** A short, single-line reason for the window (electron-updater errors carry stacks and response bodies). */
export function describeUpdateError(error: unknown): string {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  const text = error instanceof Error ? error.message : String(error);
  // electron-updater's download errors reach the event as "Cannot download "<url>", status 404: Not Found", without statusCode.
  if (status === 404 || /\bstatus 404\b/.test(text)) return "The update file is missing from the release (HTTP 404).";
  // Squirrel.Mac: "Code signature at URL file:///…/ShipIt/…/Lira.app/ did not pass validation: <reason>".
  if (/did not pass validation/.test(text)) return "The downloaded update is not signed like this app, so it was not installed.";
  const line = text.split("\n").find((part) => part.trim())?.trim() ?? "Unknown error.";
  return line.length > 240 ? `${line.slice(0, 237)}…` : line;
}

export function createDesktopUpdates(options: UpdatesOptions) {
  const timers = options.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as never) };
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const log = (message: string) => options.log?.(`[updates] ${message}`);
  const recordPath = `${options.stateDir}/${UPDATE_INSTALL_RECORD_FILE}`;

  let state = initialUpdateState(options.currentVersion);
  let configured = false;
  let active: Action | null = null;
  let actionDone: Promise<void> = Promise.resolve();
  let finishAction = () => {};
  let installing = false;
  let stopped = false;
  let lastCheckFailed = false;
  let downloadedFile: string | undefined;
  let installWatchdog: unknown;
  const handles = new Set<unknown>();

  /** Read through a call: updater events change the state while an action awaits, which narrowing cannot see. */
  const status = (): DesktopUpdateStatus => state.status;
  const set = (next: DesktopUpdateState) => {
    state = next;
    options.publish(state);
  };

  const later = (ms: number, fn: () => void) => {
    const handle = timers.setTimeout(() => {
      handles.delete(handle);
      if (!stopped) fn();
    }, ms);
    handles.add(handle);
    return handle;
  };
  const cancel = (handle: unknown) => {
    if (handle === undefined) return;
    timers.clearTimeout(handle);
    handles.delete(handle);
  };

  const start = (action: Action) => {
    active = action;
    actionDone = new Promise((resolve) => (finishAction = resolve));
  };
  const finish = (action: Action) => {
    if (active !== action) return;
    active = null;
    finishAction();
  };
  /** Lets an action through after a check in progress (at most UPDATE_CHECK_WAIT_MS). */
  const afterCheck = async () => {
    if (active !== "check") return;
    let timer: unknown;
    await Promise.race([actionDone, new Promise<void>((resolve) => (timer = timers.setTimeout(resolve, UPDATE_CHECK_WAIT_MS)))]);
    timers.clearTimeout(timer);
  };

  function readRecord(): UpdateInstallRecord | undefined {
    try {
      const value = JSON.parse(readFileSync(recordPath, "utf8")) as Partial<UpdateInstallRecord>;
      return typeof value.fromVersion === "string" && typeof value.targetVersion === "string"
        ? { fromVersion: value.fromVersion, targetVersion: value.targetVersion }
        : undefined;
    } catch {
      return undefined;
    }
  }
  const removeRecord = () => rmSync(recordPath, { force: true });
  function writeRecord(targetVersion: string) {
    try {
      mkdirSync(dirname(recordPath), { recursive: true });
      writeFileSync(recordPath, JSON.stringify({ fromVersion: options.currentVersion, targetVersion }));
    } catch (error) {
      log(`could not record the install: ${describeUpdateError(error)}`);
    }
  }

  async function check(reason: string, user = false): Promise<boolean> {
    const answer = () => {
      if (user) set({ ...state, userCheck: state.userCheck + 1 });
    };
    if (!configured || installing || stopped || state.status === "downloading" || active) {
      log(`skipped a ${reason} check (${active ?? state.status})`);
      answer();
      return false;
    }
    start("check");
    try {
      // An offer stays on screen while re-checking.
      if (!isOffered(state)) set(onCheckStart(state, now()));
      log(`checking (${reason})`);
      try {
        await options.updater!.checkForUpdates();
        lastCheckFailed = false;
      } catch (error) {
        lastCheckFailed = true;
        const message = describeUpdateError(error);
        log(`check failed: ${message}`);
        set(onCheckFailure(state, message, now()));
      }
      // A check that found the version already downloaded leaves the state where it was.
      if (status() === "checking") set(onNoUpdate(state, now()));
      return true;
    } finally {
      finish("check");
      answer();
    }
  }

  async function download(refresh = true): Promise<DesktopUpdateActionResult> {
    if (!configured || installing || state.status !== "available") return refused(state);
    await afterCheck();
    if (active || status() !== "available") return refused(state);
    start("download");
    try {
      if (refresh) {
        // electron-updater downloads what its last check found, which can be hours old.
        try {
          await options.updater!.checkForUpdates();
        } catch (error) {
          log(`refresh before download failed, keeping the known offer: ${describeUpdateError(error)}`);
        }
      }
      if (status() !== "available") return { accepted: true, completed: false, state };
      set(onDownloadStart(state));
      log(`downloading ${state.availableVersion}`);
      try {
        await options.updater!.downloadUpdate();
      } catch (error) {
        const message = describeUpdateError(error);
        log(`download failed: ${message}`);
        set(onDownloadFailure(state, message));
        return { accepted: true, completed: false, state };
      }
      return { accepted: true, completed: status() === "downloaded", state };
    } finally {
      finish("download");
    }
  }

  async function recoverFailedInstall(message: string) {
    if (!installing) return;
    installing = false;
    cancel(installWatchdog);
    installWatchdog = undefined;
    removeRecord();
    log(`install did not go through: ${message}`);
    try {
      await options.recoverInstall();
    } catch (error) {
      log(`could not restart after the failed install: ${describeUpdateError(error)}`);
    }
    set(onInstallFailure(state, message));
    finish("install");
  }

  async function install(): Promise<DesktopUpdateActionResult> {
    if (!configured || installing || stopped || state.downloadedVersion === null) return refused(state);
    await afterCheck();
    if (active || (state.status !== "downloaded" && !(state.status === "error" && state.errorContext === "install"))) return refused(state);
    // A cache cleaner can delete the archive; Squirrel.Mac would then fail every install attempt.
    if (downloadedFile && !existsSync(downloadedFile)) {
      log("the downloaded update is gone; downloading it again");
      set(onDownloadLost(state));
      const again = await download(true);
      if (!again.completed) return again;
    }
    const target = state.downloadedVersion;
    if (target === null) return refused(state);
    start("install");
    installing = true;
    writeRecord(target);
    try {
      await options.prepareInstall();
      if (!installing) return { accepted: true, completed: false, state };
      const updater = options.updater!;
      updater.autoRunAppAfterInstall = options.relaunch;
      installWatchdog = later(UPDATE_INSTALL_TIMEOUT_MS, () => void recoverFailedInstall("The update did not install in time."));
      log(`installing ${target}${options.relaunch ? "" : " without relaunching (isolated run)"}`);
      updater.quitAndInstall(true, options.relaunch);
      return { accepted: true, completed: false, state };
    } catch (error) {
      await recoverFailedInstall(describeUpdateError(error));
      return { accepted: true, completed: false, state };
    }
  }

  async function poll(reason: string) {
    if (!(await check(reason))) return;
    if (!lastCheckFailed) return;
    // A check can fire before the network is back, as right after a wake. It gets one retry.
    later(UPDATE_RETRY_DELAY_MS, () => {
      if (lastCheckFailed) void check(`${reason}-retry`);
    });
  }

  function startPollers() {
    later(UPDATE_STARTUP_DELAY_MS, () => void poll("startup"));
    const hourly = () => later(UPDATE_POLL_INTERVAL_MS, () => {
      hourly();
      void poll("poll");
    });
    hourly();
    // A machine that slept through releases checks when it wakes, not at the next interval.
    let resumeTimer: unknown;
    options.onResume?.(() => {
      if (stopped) return;
      cancel(resumeTimer);
      resumeTimer = later(UPDATE_STARTUP_DELAY_MS, () => void poll("resume"));
    });
  }

  function listen(updater: Updater) {
    updater.on("update-available", (info: { version?: unknown }) => {
      if (typeof info?.version !== "string" || installing) return;
      if (isOffered(state) && state.availableVersion === info.version) return;
      log(`update available: ${info.version}`);
      set(onUpdateAvailable(state, info.version, now()));
    });
    updater.on("update-not-available", () => {
      if (installing) return;
      // A version that did not apply and is no longer offered is nothing to retry.
      set({ ...onNoUpdate(state, now()), notAppliedVersion: null });
    });
    updater.on("download-progress", (progress: { percent?: unknown }) => {
      if (typeof progress?.percent !== "number" || state.status !== "downloading") return;
      if (progressWorthSending(state, progress.percent)) set(onDownloadProgress(state, Math.floor(progress.percent)));
    });
    updater.on("update-downloaded", (info: { version?: unknown; downloadedFile?: unknown }) => {
      if (typeof info?.version !== "string") return;
      downloadedFile = typeof info.downloadedFile === "string" ? info.downloadedFile : undefined;
      log(`downloaded ${info.version}`);
      set(onDownloadComplete(state, info.version));
    });
    updater.on("error", (error: unknown) => {
      const message = describeUpdateError(error);
      // Check and download failures also reject their own promise, which handles them.
      if (active === "install") void recoverFailedInstall(message);
      else if (!active) log(`updater error: ${message}`);
    });
  }

  return {
    get state() {
      return state;
    },
    get installing() {
      return installing;
    },
    configure() {
      const record = readRecord();
      const notApplied = record ? notAppliedInstallVersion(record, options.currentVersion) : null;
      if (!notApplied) removeRecord();
      else log(`the last install of ${notApplied} did not apply; still on ${options.currentVersion}`);
      const updater = options.updater;
      if (!updater || options.disabledReason) {
        set({ ...initialUpdateState(options.currentVersion), message: options.disabledReason ?? "Updates are off.", notAppliedVersion: notApplied });
        return;
      }
      updater.autoDownload = false;
      updater.autoInstallOnAppQuit = false;
      updater.autoRunAppAfterInstall = options.relaunch;
      // Stable only for now: the `latest` feed, no prereleases, never an older build.
      updater.channel = "latest";
      updater.allowPrerelease = false;
      updater.allowDowngrade = false;
      if (options.feedUrl) updater.setFeedURL({ provider: "generic", url: options.feedUrl });
      listen(updater);
      configured = true;
      set({ ...initialUpdateState(options.currentVersion), enabled: true, status: "idle", notAppliedVersion: notApplied });
      startPollers();
    },
    check: async (reason: string, user = false) => {
      await check(reason, user);
      return { accepted: configured, completed: true, state };
    },
    download: () => download(true),
    install,
    /** The app is quitting: no more checks; an install in progress keeps its record for the next launch. */
    stop() {
      stopped = true;
      for (const handle of handles) timers.clearTimeout(handle);
      handles.clear();
    },
  };
}

export type DesktopUpdates = ReturnType<typeof createDesktopUpdates>;
