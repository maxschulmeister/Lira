// Adapted from pingdotgg/t3code@2306a1f2 .github/workflows/release.yml (artifact staging, SHA256SUMS) and
// scripts/build-cli-archive.ts; channel rules from scripts/build-desktop-artifact.ts (apps/desktop/scripts/release-channel.ts)
/**
 * `bun run stage:release [--version <semver>] [--out <dir>] [--test] [--from <electron-builder output>] [--decide]`
 *
 * Stages a release in a local folder (default dist/release-staging/v<version>) and publishes nothing. It decides the
 * channel from the version (stable, nightly or preview; `--decide` prints only that), builds the signed DMG and ZIP with
 * the update manifest electron-builder writes for that channel (`latest-mac.yml` for stable) and their blockmaps (or
 * takes them from `--from`), archives the app's own sidecar as the CLI (`lira-darwin-arm64.tar.gz`, the name
 * install.sh and `lira update` read), and writes SHA256SUMS (and checksums.txt for older installers) over the DMG,
 * ZIP and CLI archives. Then it verifies what it staged: every manifest file's sha512 and size, the blockmaps, the
 * checksums, and that the archived CLI reports the release version. `--verify <dir>` re-runs only the verification.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { desktopVersion, packageDesktop } from "../apps/desktop/scripts/package";
import { releaseDecision, type ReleaseDecision } from "../apps/desktop/scripts/release-channel";
import { sidecarPath } from "../apps/desktop/scripts/sign";

const repo = resolve(import.meta.dir, "..");
const CLI_ARCHIVE = "lira-darwin-arm64.tar.gz";
const RELEASE_FILE = "release.json";

type FeedFile = { url: string; sha512: string; size: number };
type Feed = { version: string; files: FeedFile[]; path?: string; sha512?: string; releaseDate?: string };

const sha = (algorithm: "sha256" | "sha512", file: string, encoding: "hex" | "base64") =>
  createHash(algorithm).update(readFileSync(file)).digest(encoding);

function run(command: string[], label: string, env?: Record<string, string>) {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
  if (result.exitCode !== 0) throw new Error(`${label} failed: ${`${result.stderr}${result.stdout}`.trim()}`);
  return result.stdout.toString();
}

/** Copies one build's release files into `outDir`, archives the CLI and writes the checksums. */
export function stageRelease(options: { buildDir: string; outDir: string; decision: ReleaseDecision; productName?: string }): string[] {
  const { buildDir, outDir, decision } = options;
  const productName = options.productName ?? "Lira";
  const stem = `${productName.replace(/ /g, "-")}-${decision.version}-arm64`;
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const installers = [`${stem}.dmg`, `${stem}.zip`];
  const wanted = [...installers, ...installers.map((name) => `${name}.blockmap`), ...(decision.feedFile ? [decision.feedFile] : [])];
  for (const name of wanted) {
    const source = join(buildDir, name);
    if (!existsSync(source)) {
      throw new Error(`${buildDir} has no ${name} (it holds ${readdirSync(buildDir).join(", ")}).`);
    }
    copyFileSync(source, join(outDir, name));
  }
  const strays = readdirSync(buildDir).filter((name) => name.endsWith("-mac.yml") && name !== decision.feedFile);
  if (strays.length) throw new Error(`The ${decision.channel} build wrote another channel's manifest: ${strays.join(", ")}.`);

  // The CLI archive is the app's own signed sidecar, so the CLI, desktop and sidecar cannot drift apart.
  const app = join(buildDir, "mac-arm64", `${productName}.app`);
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "lira-cli-archive-"));
  try {
    copyFileSync(sidecarPath(app), join(scratch, "lira"));
    run(["chmod", "755", join(scratch, "lira")], "chmod");
    run(["tar", "-czf", join(outDir, CLI_ARCHIVE), "-C", scratch, "lira"], "Archiving the CLI");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const summed = [...installers, CLI_ARCHIVE].sort();
  const sums = summed.map((name) => `${sha("sha256", join(outDir, name), "hex")}  ${name}`).join("\n") + "\n";
  writeFileSync(join(outDir, "SHA256SUMS"), sums);
  // install.sh and `lira update` read SHA256SUMS; older installers read checksums.txt.
  writeFileSync(join(outDir, "checksums.txt"), sums);
  writeFileSync(join(outDir, RELEASE_FILE), `${JSON.stringify({ ...decision, files: readdirSync(outDir).sort() }, null, 2)}\n`);
  return readdirSync(outDir).sort();
}

/** Checks a staged release; returns what it verified, one line per check. Throws on the first problem. */
export function verifyStaging(dir: string): string[] {
  const lines: string[] = [];
  const release = JSON.parse(readFileSync(join(dir, RELEASE_FILE), "utf8")) as ReleaseDecision & { files: string[] };
  const decision = releaseDecision(release.version);
  for (const key of ["channel", "feedFile", "prerelease", "draft", "offeredToInstalledApps"] as const) {
    if (release[key] !== decision[key]) throw new Error(`${RELEASE_FILE} says ${key}=${release[key]}, the version decides ${decision[key]}.`);
  }
  lines.push(`v${decision.version} is ${decision.channel}: feed ${decision.feedFile ?? "none"}, prerelease ${decision.prerelease}, draft ${decision.draft}, offered to installed apps ${decision.offeredToInstalledApps}`);
  const manifests = readdirSync(dir).filter((name) => name.endsWith(".yml"));
  if (JSON.stringify(manifests) !== JSON.stringify(decision.feedFile ? [decision.feedFile] : [])) {
    throw new Error(`Staged manifests ${JSON.stringify(manifests)}; ${decision.channel} needs ${decision.feedFile ?? "none"}.`);
  }

  if (decision.feedFile) {
    const feed = Bun.YAML.parse(readFileSync(join(dir, decision.feedFile), "utf8")) as Feed;
    if (feed.version !== decision.version) throw new Error(`${decision.feedFile} offers ${feed.version}, not ${decision.version}.`);
    if (!feed.files?.length) throw new Error(`${decision.feedFile} lists no files.`);
    for (const entry of feed.files) {
      const file = join(dir, entry.url);
      if (basename(entry.url) !== entry.url || !existsSync(file)) throw new Error(`${decision.feedFile} names ${entry.url}, which is not staged.`);
      const digest = sha("sha512", file, "base64");
      const size = Bun.file(file).size;
      if (digest !== entry.sha512 || size !== entry.size) {
        throw new Error(`${entry.url}: manifest sha512/size ${entry.sha512.slice(0, 12)}…/${entry.size}, file ${digest.slice(0, 12)}…/${size}.`);
      }
      if (!existsSync(`${file}.blockmap`)) throw new Error(`${entry.url} has no blockmap for differential updates.`);
      lines.push(`${decision.feedFile} → ${entry.url}: sha512 and size (${size} bytes) match; ${entry.url}.blockmap staged`);
    }
    if (!feed.files.some((entry) => entry.url.endsWith(".zip"))) throw new Error(`${decision.feedFile} has no ZIP; Squirrel.Mac installs from the ZIP.`);
    if (feed.path && !feed.files.some((entry) => entry.url === feed.path)) throw new Error(`${decision.feedFile} path ${feed.path} is not among its files.`);
  }

  const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8");
  if (readFileSync(join(dir, "checksums.txt"), "utf8") !== sums) throw new Error("checksums.txt differs from SHA256SUMS.");
  const summed = sums.trim().split("\n").map((line) => line.split(/\s+/)[1]);
  const expected = readdirSync(dir).filter((name) => /\.(dmg|zip|tar\.gz)$/.test(name)).sort();
  if (JSON.stringify(summed) !== JSON.stringify(expected)) throw new Error(`SHA256SUMS covers ${summed.join(", ")}; staged ${expected.join(", ")}.`);
  const check = Bun.spawnSync(["shasum", "-a", "256", "-c", "SHA256SUMS"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (check.exitCode !== 0) throw new Error(`shasum -c SHA256SUMS: ${check.stdout}${check.stderr}`);
  lines.push(`shasum -a 256 -c SHA256SUMS: ${check.stdout.toString().trim().split("\n").join("; ")}`);

  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "lira-cli-verify-"));
  try {
    run(["tar", "-xzf", join(dir, CLI_ARCHIVE), "-C", scratch], `Unpacking ${CLI_ARCHIVE}`);
    if (JSON.stringify(readdirSync(scratch)) !== JSON.stringify(["lira"])) throw new Error(`${CLI_ARCHIVE} holds ${readdirSync(scratch).join(", ")}.`);
    const env = { PATH: "/usr/bin:/bin", HOME: scratch, LIRA_HOME: join(scratch, "home") };
    const version = run([join(scratch, "lira"), "--version"], "lira --version", env).trim();
    if (version !== `lira v${decision.version}`) throw new Error(`The archived CLI reports "${version}".`);
    lines.push(`${CLI_ARCHIVE}: one executable, \`lira --version\` → ${version}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return lines;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      version: { type: "string" },
      out: { type: "string" },
      from: { type: "string" },
      verify: { type: "string" },
      test: { type: "boolean", default: false },
      decide: { type: "boolean", default: false },
    },
  });
  if (values.verify) {
    for (const line of verifyStaging(resolve(values.verify))) console.log(`ok ${line}`);
    process.exit(0);
  }
  const decision = releaseDecision(values.version ?? desktopVersion());
  if (values.decide) {
    console.log(JSON.stringify(decision, null, 2));
    process.exit(0);
  }
  const outDir = resolve(values.out ?? join(repo, "dist", "release-staging", decision.tag));
  const productName = values.test ? "Lira Test" : "Lira";
  let buildDir = values.from ? resolve(values.from) : undefined;
  const scratch = buildDir ? undefined : mkdtempSync(join(realpathSync(tmpdir()), "lira-release-build-"));
  try {
    if (!buildDir) {
      buildDir = scratch!;
      await packageDesktop({ flavor: values.test ? "test" : "release", output: buildDir, sidecar: true, target: "dist", version: decision.version });
    }
    console.log(`Staged ${decision.channel} release ${decision.tag} in ${outDir} (nothing published):`);
    for (const name of stageRelease({ buildDir, outDir, decision, productName })) console.log(`  ${name}`);
    for (const line of verifyStaging(outDir)) console.log(`ok ${line}`);
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
