/**
 * `bun run audit [--audit-level moderate]`: `bun audit` against the lockfile, split by what Lira ships. An
 * advisory on a package that is bundled into the desktop shell or the server sidecar (scripts/licenses.ts, from the
 * bundler's metafiles) fails the gate at or above the level; one that only reaches build and dev tooling (electron-builder,
 * test and lint tools) is listed as a warning. `bun audit --prod` is not the shipped set: electron-updater is a
 * devDependency bundled into main.cjs, and the web app's dependencies ship inside the sidecar.
 */
import { distributedPackages } from "./licenses";

type Advisory = { id: number; url: string; title: string; severity: string; vulnerable_versions: string };
const LEVELS = ["low", "moderate", "high", "critical"];

const levelIndex = process.argv.indexOf("--audit-level");
const level = levelIndex > 0 ? process.argv[levelIndex + 1]! : "moderate";
if (!LEVELS.includes(level)) throw new Error(`--audit-level must be one of ${LEVELS.join(", ")}.`);

const audit = Bun.spawnSync([process.execPath, "audit", "--json"], { cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "pipe" });
const raw = audit.stdout.toString().trim();
// Fail closed: no output, or a failing exit with nothing to show for it, is a broken audit (registry or network), not a
// clean one. `bun audit` exits 1 whenever it finds advisories, so a non-zero exit alone is expected.
let report: Record<string, Advisory[]>;
try {
  report = JSON.parse(raw);
} catch {
  throw new Error(`bun audit did not return JSON (exit ${audit.exitCode}):\n${raw}\n${audit.stderr.toString()}`);
}
if (typeof report !== "object" || report === null || Array.isArray(report)) throw new Error(`bun audit returned unexpected JSON: ${raw.slice(0, 300)}`);
if (audit.exitCode !== 0 && Object.values(report).flat().length === 0) {
  throw new Error(`bun audit failed (exit ${audit.exitCode}) without reporting advisories:\n${raw}\n${audit.stderr.toString()}`);
}

const shipped = await distributedPackages();
const failing: string[] = [];
const devOnly = new Map<string, Advisory[]>();
for (const [name, advisories] of Object.entries(report)) {
  for (const advisory of advisories) {
    const hits = shipped.filter((entry) => entry.name === name && Bun.semver.satisfies(entry.version, advisory.vulnerable_versions));
    if (hits.length === 0) {
      devOnly.set(name, [...(devOnly.get(name) ?? []), advisory]);
    } else if (LEVELS.indexOf(advisory.severity) >= LEVELS.indexOf(level)) {
      for (const hit of hits) failing.push(`${advisory.severity}: ${hit.name}@${hit.version} (${hit.shippedIn.join(", ")}) ${advisory.title} ${advisory.url}`);
    }
  }
}

console.log(`bun audit: ${Object.values(report).flat().length} advisories; ${shipped.length} distributed packages checked at --audit-level ${level}.`);
if (devOnly.size) {
  console.log(`warning: advisories in build/dev tooling only (not distributed): ${[...devOnly].map(([name, list]) => `${name} (${list.length}, worst ${list.map((a) => a.severity).sort((a, b) => LEVELS.indexOf(b) - LEVELS.indexOf(a))[0]})`).join(", ")}`);
}
if (failing.length) {
  console.error(`Advisories on distributed packages:\n  ${failing.join("\n  ")}`);
  process.exitCode = 1;
} else {
  console.log("No advisories on distributed packages.");
}
