// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/updates/updateMachine.ts
import type { DesktopUpdateState } from "@lira/contracts/desktop-update";

export function initialUpdateState(currentVersion: string): DesktopUpdateState {
  return {
    enabled: false,
    status: "disabled",
    currentVersion,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    notAppliedVersion: null,
    userCheck: 0,
  };
}

export const isOffered = (state: DesktopUpdateState) =>
  state.status === "available" || state.status === "downloaded" || state.status === "downloading";

export function onCheckStart(state: DesktopUpdateState, checkedAt: string): DesktopUpdateState {
  const downloaded = state.downloadedVersion !== null;
  return {
    ...state,
    status: "checking",
    checkedAt,
    message: null,
    downloadPercent: downloaded ? 100 : null,
    errorContext: null,
    canRetry: false,
  };
}

export function onCheckFailure(state: DesktopUpdateState, message: string, checkedAt: string): DesktopUpdateState {
  if (state.downloadedVersion !== null) {
    return { ...state, status: "downloaded", message: null, checkedAt, downloadPercent: 100, errorContext: null, canRetry: true };
  }
  // A failed check does not withdraw the offer an earlier check found.
  if (state.status === "available") return { ...state, checkedAt };
  return { ...state, status: "error", message, checkedAt, downloadPercent: null, errorContext: "check", canRetry: true };
}

export function onUpdateAvailable(state: DesktopUpdateState, version: string, checkedAt: string): DesktopUpdateState {
  const downloaded = state.downloadedVersion === version;
  return {
    ...state,
    status: downloaded ? "downloaded" : "available",
    availableVersion: version,
    downloadedVersion: downloaded ? version : null,
    downloadPercent: downloaded ? 100 : null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: downloaded,
  };
}

export function onNoUpdate(state: DesktopUpdateState, checkedAt: string): DesktopUpdateState {
  if (state.downloadedVersion !== null) {
    return {
      ...state,
      status: "downloaded",
      availableVersion: state.downloadedVersion,
      downloadPercent: 100,
      checkedAt,
      message: null,
      errorContext: null,
      canRetry: true,
    };
  }
  return {
    ...state,
    status: "up-to-date",
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function onDownloadStart(state: DesktopUpdateState): DesktopUpdateState {
  return { ...state, status: "downloading", downloadPercent: 0, message: null, errorContext: null, canRetry: false };
}

/** A failed download keeps the offer, so the user can try again. */
export function onDownloadFailure(state: DesktopUpdateState, message: string): DesktopUpdateState {
  return {
    ...state,
    status: state.availableVersion ? "available" : "error",
    message,
    downloadPercent: null,
    errorContext: "download",
    canRetry: state.availableVersion !== null,
  };
}

export function onDownloadProgress(state: DesktopUpdateState, percent: number): DesktopUpdateState {
  return { ...state, status: "downloading", downloadPercent: percent, message: null, errorContext: null, canRetry: false };
}

export function onDownloadComplete(state: DesktopUpdateState, version: string): DesktopUpdateState {
  return {
    ...state,
    status: "downloaded",
    availableVersion: version,
    downloadedVersion: version,
    downloadPercent: 100,
    message: null,
    errorContext: null,
    canRetry: true,
  };
}

/** The downloaded archive is gone (a cache cleaner): offer the version again. */
export function onDownloadLost(state: DesktopUpdateState): DesktopUpdateState {
  if (state.downloadedVersion === null) return state;
  return {
    ...state,
    status: "available",
    availableVersion: state.downloadedVersion,
    downloadedVersion: null,
    downloadPercent: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function onInstallFailure(state: DesktopUpdateState, message: string): DesktopUpdateState {
  return { ...state, status: "downloaded", message, errorContext: "install", canRetry: true };
}

/** Only a progress step of 10% (or the end) is worth a message to the window. */
export function progressWorthSending(state: DesktopUpdateState, percent: number): boolean {
  if (state.status !== "downloading" || state.downloadPercent === null) return true;
  return Math.floor(percent / 10) !== Math.floor(state.downloadPercent / 10) || percent >= 100;
}

export type UpdateInstallRecord = { fromVersion: string; targetVersion: string };

/** The version an earlier install was meant to bring, when this launch is still the version it left. */
export function notAppliedInstallVersion(record: UpdateInstallRecord, appVersion: string): string | null {
  return record.fromVersion === appVersion && record.targetVersion !== appVersion ? record.targetVersion : null;
}
