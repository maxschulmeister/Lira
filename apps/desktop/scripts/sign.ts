/**
 * macOS signing for local builds, run by electron-builder's afterPack so the DMG and ZIP carry a signed app. With no
 * identity (no Developer ID yet) it signs ad hoc. `LIRA_MAC_SIGN_IDENTITY` (a certificate SHA-1, or its name) and
 * `LIRA_MAC_SIGN_KEYCHAIN` sign with a local test identity from that keychain file instead, never from the login
 * keychain: Squirrel.Mac installs an update only when it is signed like the running app, which an ad-hoc signature (its
 * code hash) never is. The Bun sidecar in Contents/Resources is not a nested-code location `--deep` walks, so it is signed
 * first, on its own, then sealed into the bundle's signature as a resource.
 */
import { join } from "node:path";
import type { AfterPackContext } from "electron-builder";

const SIDECAR_IDENTIFIER = "com.lira.app.server";

function codesign(args: string[]): string {
  const run = Bun.spawnSync(["codesign", ...args], { stdout: "pipe", stderr: "pipe" });
  const output = `${run.stdout.toString()}${run.stderr.toString()}`.trim();
  if (run.exitCode !== 0) throw new Error(`codesign ${args.join(" ")} failed:\n${output}`);
  return output;
}

export const sidecarPath = (app: string) => join(app, "Contents", "Resources", "lira");

export type SigningIdentity = { identity: string; keychain: string };

/** The test identity named in the environment, if any (both variables, or neither). */
export function signingIdentityFromEnv(env: Record<string, string | undefined> = process.env): SigningIdentity | undefined {
  const identity = env.LIRA_MAC_SIGN_IDENTITY?.trim();
  const keychain = env.LIRA_MAC_SIGN_KEYCHAIN?.trim();
  if (!identity && !keychain) return undefined;
  if (!identity || !keychain) throw new Error("Set both LIRA_MAC_SIGN_IDENTITY and LIRA_MAC_SIGN_KEYCHAIN, or neither.");
  return { identity, keychain };
}

/** Signs the sidecar, then the bundle; ad hoc without `signer`. No timestamp: a local identity has no Apple timestamp. */
export function signApp(app: string, signer?: SigningIdentity): void {
  const sign = signer ? ["--sign", signer.identity, "--keychain", signer.keychain, "--timestamp=none"] : ["--sign", "-"];
  codesign(["--force", ...sign, "--identifier", SIDECAR_IDENTIFIER, sidecarPath(app)]);
  codesign(["--force", "--deep", ...sign, app]);
}

/** `codesign --verify --deep --strict` on the bundle and the sidecar; returns each one's signature kind for reports. */
export function verifySignatures(app: string): { app: string; sidecar: string } {
  const kind = (path: string) => {
    codesign(["--verify", "--deep", "--strict", "--verbose=2", path]);
    const details = codesign(["--display", "--verbose=2", path]);
    const signature = /^Signature=(.+)$/m.exec(details)?.[1] ?? /^Authority=(.+)$/m.exec(details)?.[1] ?? "unknown";
    return `${/^Identifier=(.+)$/m.exec(details)?.[1] ?? "?"} (${signature})`;
  };
  return { app: kind(app), sidecar: kind(sidecarPath(app)) };
}

export default function afterPack(context: AfterPackContext): void {
  if (context.electronPlatformName !== "darwin") return;
  signApp(join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`), signingIdentityFromEnv());
}
