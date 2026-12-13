import { join } from "node:path";
import { compareVersions, releaseFeed, runtimeLayout, stageRelease } from "./cli/runtime";

export type ServerUpdateState = {
  status: "idle" | "available" | "installing" | "error";
  currentVersion: string;
  availableVersion?: string;
  message?: string;
};
let active: ReturnType<typeof createServerUpdates> | undefined;
export const serverUpdates = () => active;

export function createServerUpdates(input: { appRoot: string; version: string; exit(): void }) {
  let state: ServerUpdateState = { status: "idle", currentVersion: input.version };
  let checking: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const feed = releaseFeed();
  const check = () => checking ??= (async () => {
    try {
      const url = process.env.LIRA_RELEASE_BASE_URL
        ? `${feed.baseUrl}/latest.json`
        : "https://api.github.com/repos/sairajchouhan/Lira/releases/latest";
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Update check returned HTTP ${response.status}.`);
      const release: unknown = await response.json();
      const version = release && typeof release === "object" && "tag_name" in release && typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
      if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new Error("The update feed returned an invalid version.");
      if (state.status !== "installing") state = compareVersions(version, input.version) > 0
        ? { status: "available", currentVersion: input.version, availableVersion: version }
        : { status: "idle", currentVersion: input.version };
    } finally { checking = undefined; }
  })();
  const background = async (allowRetry: boolean) => {
    try { await check(); }
    catch {
      if (allowRetry) retry = setTimeout(() => void background(false), 120_000).unref();
    }
  };
  const manager = {
    get state() { return state; }, check,
    async install() {
      const version = state.availableVersion;
      if (!version || state.status === "installing") throw new Error("No update is ready to install.");
      state = { status: "installing", currentVersion: input.version, availableVersion: version };
      try {
        await stageRelease({ layout: runtimeLayout(join(input.appRoot, "runtime")), feed, version });
        setTimeout(input.exit, 300).unref();
      } catch (error) {
        state = { status: "error", currentVersion: input.version, availableVersion: version,
          message: error instanceof Error ? error.message : "The update could not be installed." };
        throw error;
      }
    },
    start() {
      active = manager;
      timer = setTimeout(() => { void background(true); timer = setInterval(() => void background(true), 3_600_000).unref(); }, 15_000).unref();
    },
    stop() { if (timer) clearInterval(timer); if (retry) clearTimeout(retry); if (active === manager) active = undefined; },
  };
  return manager;
}
