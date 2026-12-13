// Adapted from pingdotgg/t3code@2306a1f2 scripts/build-desktop-artifact.ts (resolveDesktopUpdateChannel,
// isDesktopPreviewVersion, resolveGitHubPublishConfig) and docs/operations/03_release.md "Channels and triggers"
/**
 * Which release a version makes, decided from the version alone as T3 does. Stable (`1.2.3`) writes the `latest` feed the
 * installed app reads; nightly (`1.2.3-nightly.20261209.4`) is a GitHub prerelease with its own `nightly` feed, which
 * installed apps do not read yet (stable only for now); preview (`1.2.3-preview.20261209.1`, `1.2.3-pr.42`) is a draft
 * with no feed at all. Any other prerelease is refused.
 */
export type ReleaseChannel = "stable" | "nightly" | "preview";

export type ReleaseDecision = {
  version: string;
  channel: ReleaseChannel;
  tag: string;
  /** electron-builder's update channel, or null when no update manifest is written. */
  feedChannel: "latest" | "nightly" | null;
  /** The macOS manifest the release carries (`<channel>-mac.yml`). */
  feedFile: string | null;
  /** Whether an installed Lira (stable track) is offered this release. */
  offeredToInstalledApps: boolean;
  prerelease: boolean;
  draft: boolean;
};

export const RELEASE_REPOSITORY = { owner: "sairajchouhan", repo: "Lira" } as const;

const STABLE = /^\d+\.\d+\.\d+$/;
const NIGHTLY = /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;
const PREVIEW = /^\d+\.\d+\.\d+-(?:preview\.\d{8}\.\d+|pr\.\d+(?:\.\d+)*)$/;

export function releaseDecision(raw: string): ReleaseDecision {
  const version = raw.trim().replace(/^v/, "");
  const base = { version, tag: `v${version}` };
  if (STABLE.test(version)) {
    return { ...base, channel: "stable", feedChannel: "latest", feedFile: "latest-mac.yml", offeredToInstalledApps: true, prerelease: false, draft: false };
  }
  if (NIGHTLY.test(version)) {
    return { ...base, channel: "nightly", feedChannel: "nightly", feedFile: "nightly-mac.yml", offeredToInstalledApps: false, prerelease: true, draft: false };
  }
  if (PREVIEW.test(version)) {
    return { ...base, channel: "preview", feedChannel: null, feedFile: null, offeredToInstalledApps: false, prerelease: true, draft: true };
  }
  throw new Error(`"${raw}" is not a release version: use 1.2.3 (stable), 1.2.3-nightly.YYYYMMDD.N or 1.2.3-preview.YYYYMMDD.N.`);
}

/** electron-builder's publish config for a decision: the GitHub feed baked into app-update.yml, or none (preview). */
export function publishConfig(decision: ReleaseDecision) {
  if (!decision.feedChannel) return null;
  return {
    provider: "github" as const,
    ...RELEASE_REPOSITORY,
    releaseType: decision.prerelease ? ("prerelease" as const) : ("release" as const),
    ...(decision.feedChannel === "nightly" ? { channel: "nightly" } : {}),
  };
}
