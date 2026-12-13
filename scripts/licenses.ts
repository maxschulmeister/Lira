/**
 * `bun run licenses`: the third-party code Lira distributes and its licenses, from what the bundler actually
 * pulls in (Bun.build metafiles), not from package.json ranges: the Electron shell (main.cjs/preload.cjs, which bundles
 * electron-updater though it is a devDependency), and the server sidecar with the web app it embeds. The Electron
 * (Chromium) and Bun runtimes ship inside every desktop package and sidecar too.
 *
 * Writes dist/licenses/THIRD_PARTY_LICENSES.txt (packaged into the app's Resources by apps/desktop/scripts/package.ts)
 * and dist/licenses/licenses.json, sorted and without timestamps so the same tree gives the same bytes. Fails when a
 * distributed package has no license or a license on the deny list. THIRD_PARTY_NOTICES (hand-written, for copied T3
 * source) stays as it is and leads the generated file.
 *
 *   bun run licenses [--out <dir>]
 */
import tailwind from "bun-plugin-tailwind";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

const repo = resolve(import.meta.dir, "..");

export type DistributedPackage = {
  name: string;
  version: string;
  license: string;
  /** Which shipped artifacts carry it. */
  shippedIn: string[];
  repository?: string;
  licenseText?: string;
};

/** Copyleft licenses that may not be bundled into Lira's MIT code without review. */
const DENIED = /\b(A?GPL|SSPL|EUPL|CC-BY-NC|BUSL)\b/i;
const LICENSE_FILE = /^(licen[sc]e|copying|notice)(\.(md|txt|markdown))?$/i;

type BundleEntry = { artifact: string; entrypoints: string[]; target: "node" | "bun"; format: "cjs" | "esm"; external?: string[]; web?: boolean };

const BUNDLES: BundleEntry[] = [
  // Mirrors apps/desktop/scripts/build.ts.
  { artifact: "desktop shell", entrypoints: ["apps/desktop/src/main.ts", "apps/desktop/src/preload.ts"], target: "node", format: "cjs", external: ["electron"] },
  // Mirrors scripts/build-binary.ts (minus --compile): the CLI, the server and the web app it embeds.
  { artifact: "server sidecar and CLI", entrypoints: ["apps/server/src/cli/index.ts"], target: "bun", format: "esm", web: true },
];

/** node_modules/.bun/<store>/node_modules/<name>/… or node_modules/<name>/… → the package's directory. */
function packageRoot(input: string): string | undefined {
  const parts = input.split("/");
  const last = parts.lastIndexOf("node_modules");
  if (last < 0) return undefined;
  const scoped = parts[last + 1]?.startsWith("@");
  return parts.slice(0, last + (scoped ? 3 : 2)).join("/");
}

function repositoryUrl(manifest: { repository?: string | { url?: string } }): string | undefined {
  const raw = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  return raw?.replace(/^git\+/, "").replace(/\.git$/, "") || undefined;
}

function licenseOf(manifest: { license?: string | { type?: string }; licenses?: Array<{ type?: string }> }): string {
  if (typeof manifest.license === "string") return manifest.license;
  if (manifest.license?.type) return manifest.license.type;
  return manifest.licenses?.map((entry) => entry.type).filter(Boolean).join(" OR ") || "UNKNOWN";
}

function licenseText(directory: string): string | undefined {
  const file = readdirSync(directory).filter((name) => LICENSE_FILE.test(name)).sort()[0];
  return file ? readFileSync(join(directory, file), "utf8").trim() : undefined;
}

async function bundledPackageDirs(bundle: BundleEntry): Promise<string[]> {
  const outdir = mkdtempSync(join(realpathSync(tmpdir()), "lira-licenses-"));
  try {
    const result = await Bun.build({
      entrypoints: bundle.entrypoints.map((file) => join(repo, file)),
      outdir,
      target: bundle.target,
      format: bundle.format,
      external: bundle.external,
      metafile: true,
      ...(bundle.web ? { plugins: [tailwind], reactCompiler: true, minify: true } : {}),
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    if (!result.success || !result.metafile) throw new Error(`Could not bundle the ${bundle.artifact}: ${result.logs.map(String).join("\n")}`);
    const roots = new Set<string>();
    for (const input of Object.keys(result.metafile.inputs)) {
      const root = packageRoot(input.split(sep).join("/"));
      if (root) roots.add(resolve(repo, root));
    }
    return [...roots];
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

/** Every third-party package the desktop app and CLI ship, with its license, sorted by name. */
export async function distributedPackages(): Promise<DistributedPackage[]> {
  const byKey = new Map<string, DistributedPackage>();
  const add = (entry: Omit<DistributedPackage, "shippedIn">, artifact: string) => {
    const key = `${entry.name}@${entry.version}`;
    const known = byKey.get(key);
    if (known) {
      if (!known.shippedIn.includes(artifact)) known.shippedIn.push(artifact);
    } else {
      byKey.set(key, { ...entry, shippedIn: [artifact] });
    }
  };
  for (const bundle of BUNDLES) {
    const dirs = await bundledPackageDirs(bundle);
    // The Tailwind plugin writes Tailwind's own CSS (preflight, utilities) into the web bundle.
    if (bundle.web) dirs.push(dirname(Bun.resolveSync("tailwindcss/package.json", join(repo, "apps/web"))));
    for (const directory of dirs) {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      if (typeof manifest.name !== "string" || manifest.name.startsWith("@lira/")) continue;
      add({ name: manifest.name, version: manifest.version, license: licenseOf(manifest), repository: repositoryUrl(manifest), licenseText: licenseText(directory) }, bundle.artifact);
    }
  }
  // The runtimes: Electron (with Chromium and Node) in the app bundle, Bun compiled into the sidecar.
  const electronPackage = dirname(Bun.resolveSync("electron/package.json", join(repo, "apps/desktop")));
  const electron = JSON.parse(readFileSync(join(electronPackage, "package.json"), "utf8"));
  const electronLicense = join(electronPackage, "dist", "LICENSE");
  add({
    name: "electron",
    version: electron.version,
    license: licenseOf(electron),
    repository: repositoryUrl(electron),
    licenseText: `${existsSync(electronLicense) ? readFileSync(electronLicense, "utf8").trim() : licenseText(electronPackage) ?? ""}\n\n` +
      "Chromium, Node.js and the other components Electron ships are listed with their licenses in LICENSES.chromium.html, " +
      "next to this file in the app's Resources.",
  }, "desktop app runtime");
  add({
    name: "bun",
    version: Bun.version,
    license: "MIT",
    repository: "https://github.com/oven-sh/bun",
    licenseText: "Bun is MIT-licensed. The Bun runtime compiled into the Lira server statically links JavaScriptCore " +
      "(WebKit, LGPL-2.1) and other libraries; their licenses are listed at https://bun.com/docs/project/licensing.",
  }, "server sidecar and CLI");
  for (const entry of byKey.values()) entry.shippedIn.sort();
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

export function licenseProblems(packages: DistributedPackage[]): string[] {
  return packages.flatMap((entry) => {
    const id = `${entry.name}@${entry.version}`;
    if (entry.license === "UNKNOWN") return [`${id} declares no license`];
    if (DENIED.test(entry.license) && !/\bOR\b/.test(entry.license)) return [`${id} is ${entry.license}`];
    return [];
  });
}

export function renderNotices(packages: DistributedPackage[]): string {
  const notices = readFileSync(join(repo, "THIRD_PARTY_NOTICES"), "utf8").trim();
  const sections = packages.map((entry) => [
    "-".repeat(80),
    `${entry.name} ${entry.version} — ${entry.license}`,
    ...(entry.repository ? [entry.repository] : []),
    `Shipped in: ${entry.shippedIn.join(", ")}`,
    "",
    entry.licenseText ?? `(No license file in the package; it declares ${entry.license}.)`,
  ].join("\n"));
  return [
    "Lira third-party notices",
    "",
    notices,
    "",
    "=".repeat(80),
    `Third-party packages distributed with Lira (${packages.length})`,
    "",
    ...sections,
    "",
  ].join("\n");
}

/** Writes THIRD_PARTY_LICENSES.txt and licenses.json into `out`; returns the packages and any license problems. */
export async function writeLicenseReport(out: string): Promise<{ packages: DistributedPackage[]; problems: string[]; text: string }> {
  const packages = await distributedPackages();
  mkdirSync(out, { recursive: true });
  const text = join(out, "THIRD_PARTY_LICENSES.txt");
  writeFileSync(text, renderNotices(packages));
  writeFileSync(join(out, "licenses.json"), JSON.stringify(packages.map(({ licenseText: _text, ...entry }) => entry), null, 2) + "\n");
  return { packages, problems: licenseProblems(packages), text };
}

if (import.meta.main) {
  const index = process.argv.indexOf("--out");
  const out = resolve(index > 0 ? process.argv[index + 1]! : join(repo, "dist", "licenses"));
  const { packages, problems, text } = await writeLicenseReport(out);
  const counts = new Map<string, number>();
  for (const entry of packages) counts.set(entry.license, (counts.get(entry.license) ?? 0) + 1);
  console.log(`${packages.length} distributed packages: ${[...counts].sort((a, b) => b[1] - a[1]).map(([license, count]) => `${license} ${count}`).join(", ")}`);
  console.log(`wrote ${relative(process.cwd(), text) || text}`);
  if (problems.length) {
    console.error(`License problems:\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
  }
}
