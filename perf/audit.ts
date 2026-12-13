/**
 * Reusable, recalculatable performance audit for LocalBoard (Web + Electron + SQLite).
 *
 * Usage:
 *   bun run perf:audit [--save <name-or-path>] [--compare <name-or-path>] [--desktop-issues <N>] [--skip-desktop]
 *
 * Snapshots are written to `.raj/tmp/perf-<name>.json` when `<name>` is a bare label, or to the given path.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { configureCacheDatabase, issueStore } from "../apps/server/src/issue-store";

const repo = resolve(import.meta.dir, "..");
const webDist = join(repo, "apps/web/dist");

type ChunkInfo = { file: string; bytes: number; gzipBytes: number; sha256: string };
type PackageSize = { name: string; sourceKB: number };

type BundleMetrics = {
  buildMs: number;
  entryJs: ChunkInfo[];
  entryCss: ChunkInfo[];
  entryJsBytes: number;
  entryJsGzipBytes: number;
  entryCssBytes: number;
  entryCssGzipBytes: number;
  totalJsBytes: number;
  totalJsGzipBytes: number;
  totalCssBytes: number;
  totalCssGzipBytes: number;
  cssChunkCount: number;
  duplicateCssChunks: number;
  duplicateCssBytes: number;
  fontBytes: number;
  topEntryPackages: PackageSize[];
};

type SqliteMetrics = {
  issues: number;
  slimsMs: number;
  propertyProgressMs: number;
  searchTextMs: number;
  ftsSearchMs?: number;
  pragmas: Record<string, string | number>;
};

type DesktopMetrics = {
  total: number;
  initialMiB: number;
  peakSampledMiB: number;
  boardMedianMs: number;
  boardMaxMs: number;
  boardCpuMs: number;
  forwardMedianMs: number;
  forwardCpuMs: number;
  backMedianMs: number;
  backCpuMs: number;
};

type AuditReport = {
  timestamp: string;
  gitSha: string;
  bundle: BundleMetrics;
  sqlite: SqliteMetrics;
  desktop?: DesktopMetrics;
};

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function snapshotPath(nameOrPath: string): string {
  if (nameOrPath.includes("/") || nameOrPath.endsWith(".json")) return resolve(nameOrPath);
  const dir = join(repo, ".raj/tmp");
  mkdirSync(dir, { recursive: true });
  return join(dir, `perf-${nameOrPath}.json`);
}

function gitSha(): string {
  const proc = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: repo });
  return proc.stdout.toString().trim() || "unknown";
}

function measureBundle(): BundleMetrics {
  const t0 = performance.now();
  const build = Bun.spawnSync([process.execPath, "build.ts"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) {
    throw new Error(`Web build failed:\n${build.stderr.toString()}\n${build.stdout.toString()}`);
  }
  const buildMs = Math.round(performance.now() - t0);

  const html = readFileSync(join(webDist, "index.html"), "utf8");
  const entryJsNames = [...html.matchAll(/<script[^>]+src="\.\/([^"]+\.js)"/g)].map((m) => m[1]!);
  const entryCssNames = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\.\/([^"]+\.css)"/g)].map((m) => m[1]!);

  const files = readdirSync(webDist).filter((f) => statSync(join(webDist, f)).isFile());
  const info = (file: string): ChunkInfo => {
    const buf = readFileSync(join(webDist, file));
    return {
      file,
      bytes: buf.byteLength,
      gzipBytes: Bun.gzipSync(buf).byteLength,
      sha256: createHash("sha256").update(buf).digest("hex").slice(0, 12),
    };
  };

  const jsChunks = files.filter((f) => f.endsWith(".js")).map(info);
  const cssChunks = files.filter((f) => f.endsWith(".css")).map(info);
  const fontBytes = files.filter((f) => /\.(woff2?|ttf|otf)$/.test(f)).reduce((s, f) => s + statSync(join(webDist, f)).size, 0);

  const entryJs = entryJsNames.map((n) => jsChunks.find((c) => c.file === n)!).filter(Boolean);
  const entryCss = entryCssNames.map((n) => cssChunks.find((c) => c.file === n)!).filter(Boolean);

  const cssByHash = new Map<string, ChunkInfo[]>();
  for (const c of cssChunks) {
    const group = cssByHash.get(c.sha256) ?? [];
    group.push(c);
    cssByHash.set(c.sha256, group);
  }
  let duplicateCssChunks = 0;
  let duplicateCssBytes = 0;
  for (const group of cssByHash.values()) {
    if (group.length > 1) {
      duplicateCssChunks += group.length - 1;
      duplicateCssBytes += (group.length - 1) * group[0]!.bytes;
    }
  }

  // Top packages inside entry JS from sourcemap
  const topEntryPackages: PackageSize[] = [];
  const mainEntry = entryJs[0]?.file;
  if (mainEntry && existsSync(join(webDist, `${mainEntry}.map`))) {
    const map = JSON.parse(readFileSync(join(webDist, `${mainEntry}.map`), "utf8")) as {
      sources: string[];
      sourcesContent?: string[];
    };
    const sizes = new Map<string, number>();
    map.sources.forEach((s, i) => {
      const m = s.match(/\.bun\/([^/]+)/);
      const key = m ? m[1]!.replace(/@[^@]+$/, "") : s.replace(/^(\.\.\/)+/, "").split("/").slice(0, 3).join("/");
      const len = (map.sourcesContent?.[i] ?? "").length;
      sizes.set(key, (sizes.get(key) ?? 0) + len);
    });
    for (const [name, bytes] of [...sizes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
      topEntryPackages.push({ name, sourceKB: Math.round((bytes / 1024) * 10) / 10 });
    }
  }

  return {
    buildMs,
    entryJs,
    entryCss,
    entryJsBytes: entryJs.reduce((s, c) => s + c.bytes, 0),
    entryJsGzipBytes: entryJs.reduce((s, c) => s + c.gzipBytes, 0),
    entryCssBytes: entryCss.reduce((s, c) => s + c.bytes, 0),
    entryCssGzipBytes: entryCss.reduce((s, c) => s + c.gzipBytes, 0),
    totalJsBytes: jsChunks.reduce((s, c) => s + c.bytes, 0),
    totalJsGzipBytes: jsChunks.reduce((s, c) => s + c.gzipBytes, 0),
    totalCssBytes: cssChunks.reduce((s, c) => s + c.bytes, 0),
    totalCssGzipBytes: cssChunks.reduce((s, c) => s + c.gzipBytes, 0),
    cssChunkCount: cssChunks.length,
    duplicateCssChunks,
    duplicateCssBytes,
    fontBytes,
    topEntryPackages,
  };
}

function measureSqlite(count = 10_000): SqliteMetrics {
  const dir = join(tmpdir(), `localboard-perf-sqlite-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "cache.db");
  const db = new Database(dbPath, { create: true, strict: true });
  try {
    configureCacheDatabase(db);
    const store = issueStore(db);
    const updated = "2026-01-01T00:00:00Z";
    db.transaction(() => {
      for (let i = 0; i < count; i++) {
        const board = (i % 2) + 1;
        const key = `PERF-${i + 1}`;
        store.see(key, board, 1);
        store.put({
          key,
          slim: {
            key,
            boards: [board],
            summary: `Performance audit issue ${key}`,
            status: String(i % 4),
            rank: String(i).padStart(10, "0"),
            type: "Task",
            labels: [`area-${i % 50}`],
            priority: ["High", "Medium", "Low"][i % 3],
            assignee: { id: String(i % 100), name: `Member ${i % 100}` },
            created: updated,
            updated,
            description: `Description body for ${key} with searchable text`,
            commentText: i % 5 === 0 ? `Comment on ${key}` : "",
          },
          full: { key, fields: { updated } },
        });
      }
    })();

    const median = (fn: () => void, runs = 5) => {
      const times: number[] = [];
      for (let i = 0; i < runs; i++) {
        const t0 = performance.now();
        fn();
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      return Math.round(times[Math.floor(times.length / 2)]! * 10) / 10;
    };

    const slimsMs = median(() => { store.slims([1, 2]); });
    const propertyProgressMs = median(() => { store.propertyProgress([1, 2]); });
    const searchTextMs = median(() => { store.searchText([1, 2]); });
    const ftsSearchMs = median(() => { store.ftsSearch([1, 2], "PERF-9876", 50); });

    const pragma = (name: string) => {
      const row = db.query<Record<string, string | number>, []>(`PRAGMA ${name}`).get();
      return row ? Object.values(row)[0]! : "n/a";
    };

    return {
      issues: count,
      slimsMs,
      propertyProgressMs,
      searchTextMs,
      ftsSearchMs,
      pragmas: {
        journal_mode: pragma("journal_mode"),
        synchronous: pragma("synchronous"),
        cache_size: pragma("cache_size"),
        mmap_size: pragma("mmap_size"),
        temp_store: pragma("temp_store"),
      },
    };
  } finally {
    db.close();
    try { Bun.spawnSync(["rm", "-rf", dir]); } catch {}
  }
}

function measureDesktop(issues: number): DesktopMetrics {
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", join(repo, "perf/desktop.ts"), String(issues)], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`perf:desktop failed:\n${proc.stderr.toString()}`);
  }
  const parsed = JSON.parse(proc.stdout.toString()) as {
    total: number;
    initialMiB: number;
    peakSampledMiB: number;
    summary: {
      board: { medianMs: number; maxMs: number; meanCpuMs: number };
      forward: { medianMs: number; meanCpuMs: number };
      back: { medianMs: number; meanCpuMs: number };
    };
  };
  return {
    total: parsed.total,
    initialMiB: Math.round(parsed.initialMiB * 10) / 10,
    peakSampledMiB: Math.round(parsed.peakSampledMiB * 10) / 10,
    boardMedianMs: Math.round(parsed.summary.board.medianMs * 10) / 10,
    boardMaxMs: Math.round(parsed.summary.board.maxMs * 10) / 10,
    boardCpuMs: Math.round(parsed.summary.board.meanCpuMs * 10) / 10,
    forwardMedianMs: Math.round(parsed.summary.forward.medianMs * 10) / 10,
    forwardCpuMs: Math.round(parsed.summary.forward.meanCpuMs * 10) / 10,
    backMedianMs: Math.round(parsed.summary.back.medianMs * 10) / 10,
    backCpuMs: Math.round(parsed.summary.back.meanCpuMs * 10) / 10,
  };
}

const kb = (b: number) => `${(b / 1024).toFixed(1)} KB`;
const delta = (before: number, after: number, unit: string) => {
  const diff = after - before;
  const pct = before ? ((diff / before) * 100).toFixed(1) : "0.0";
  const sign = diff > 0 ? "+" : "";
  const val = unit === "KB" ? `${sign}${(diff / 1024).toFixed(1)} KB` : `${sign}${diff.toFixed(1)}${unit}`;
  return `${val} (${sign}${pct}%)`;
};

function printReport(report: AuditReport, base?: AuditReport) {
  console.log(`\n=== LocalBoard Performance Audit (${report.gitSha}) ===`);
  const rows: [string, string, string?, string?][] = [
    ["Entry JS (raw)", kb(report.bundle.entryJsBytes), base ? kb(base.bundle.entryJsBytes) : undefined, base ? delta(base.bundle.entryJsBytes, report.bundle.entryJsBytes, "KB") : undefined],
    ["Entry JS (gzip)", kb(report.bundle.entryJsGzipBytes), base ? kb(base.bundle.entryJsGzipBytes) : undefined, base ? delta(base.bundle.entryJsGzipBytes, report.bundle.entryJsGzipBytes, "KB") : undefined],
    ["Total JS (raw)", kb(report.bundle.totalJsBytes), base ? kb(base.bundle.totalJsBytes) : undefined, base ? delta(base.bundle.totalJsBytes, report.bundle.totalJsBytes, "KB") : undefined],
    ["Entry CSS (raw)", kb(report.bundle.entryCssBytes), base ? kb(base.bundle.entryCssBytes) : undefined, base ? delta(base.bundle.entryCssBytes, report.bundle.entryCssBytes, "KB") : undefined],
    ["Total CSS (raw)", `${kb(report.bundle.totalCssBytes)} (${report.bundle.cssChunkCount} files)`, base ? `${kb(base.bundle.totalCssBytes)} (${base.bundle.cssChunkCount} files)` : undefined, base ? delta(base.bundle.totalCssBytes, report.bundle.totalCssBytes, "KB") : undefined],
    ["Duplicate CSS", `${kb(report.bundle.duplicateCssBytes)} (${report.bundle.duplicateCssChunks} dupes)`, base ? `${kb(base.bundle.duplicateCssBytes)} (${base.bundle.duplicateCssChunks} dupes)` : undefined, base ? delta(base.bundle.duplicateCssBytes, report.bundle.duplicateCssBytes, "KB") : undefined],
    ["Web build time", `${report.bundle.buildMs} ms`, base ? `${base.bundle.buildMs} ms` : undefined, base ? delta(base.bundle.buildMs, report.bundle.buildMs, "ms") : undefined],
    [`SQLite slims (${report.sqlite.issues})`, `${report.sqlite.slimsMs} ms`, base ? `${base.sqlite.slimsMs} ms` : undefined, base ? delta(base.sqlite.slimsMs, report.sqlite.slimsMs, "ms") : undefined],
    [`SQLite progress (${report.sqlite.issues})`, `${report.sqlite.propertyProgressMs} ms`, base ? `${base.sqlite.propertyProgressMs} ms` : undefined, base ? delta(base.sqlite.propertyProgressMs, report.sqlite.propertyProgressMs, "ms") : undefined],
    [`SQLite searchText (${report.sqlite.issues})`, `${report.sqlite.searchTextMs} ms`, base ? `${base.sqlite.searchTextMs} ms` : undefined, base ? delta(base.sqlite.searchTextMs, report.sqlite.searchTextMs, "ms") : undefined],
    ...(report.sqlite.ftsSearchMs !== undefined
      ? [[`SQLite FTS5 search (${report.sqlite.issues})`, `${report.sqlite.ftsSearchMs} ms`, base?.sqlite.ftsSearchMs !== undefined ? `${base.sqlite.ftsSearchMs} ms` : undefined, base?.sqlite.ftsSearchMs !== undefined ? delta(base.sqlite.ftsSearchMs, report.sqlite.ftsSearchMs, "ms") : undefined] as [string, string, string?, string?]]
      : []),
  ];
  if (report.desktop) {
    const d = report.desktop;
    const bd = base?.desktop;
    rows.push(
      [`Desktop initial MiB (${d.total})`, `${d.initialMiB} MiB`, bd ? `${bd.initialMiB} MiB` : undefined, bd ? delta(bd.initialMiB, d.initialMiB, " MiB") : undefined],
      [`Desktop peak MiB (${d.total})`, `${d.peakSampledMiB} MiB`, bd ? `${bd.peakSampledMiB} MiB` : undefined, bd ? delta(bd.peakSampledMiB, d.peakSampledMiB, " MiB") : undefined],
      ["Desktop board switch (med)", `${d.boardMedianMs} ms`, bd ? `${bd.boardMedianMs} ms` : undefined, bd ? delta(bd.boardMedianMs, d.boardMedianMs, "ms") : undefined],
      ["Desktop issue J (med)", `${d.forwardMedianMs} ms`, bd ? `${bd.forwardMedianMs} ms` : undefined, bd ? delta(bd.forwardMedianMs, d.forwardMedianMs, "ms") : undefined],
      ["Desktop issue K (med)", `${d.backMedianMs} ms`, bd ? `${bd.backMedianMs} ms` : undefined, bd ? delta(bd.backMedianMs, d.backMedianMs, "ms") : undefined],
    );
  }
  for (const [label, cur, prev, diff] of rows) {
    if (base && prev !== undefined && diff !== undefined) {
      console.log(`  ${label.padEnd(28)} ${prev.padStart(18)}  ->  ${cur.padStart(18)}   ${diff}`);
    } else {
      console.log(`  ${label.padEnd(28)} ${cur}`);
    }
  }
  console.log("\nTop entry JS packages (source KB):");
  for (const pkg of report.bundle.topEntryPackages.slice(0, 8)) {
    console.log(`  ${pkg.sourceKB.toFixed(1).padStart(7)} KB  ${pkg.name}`);
  }
}

const skipDesktop = process.argv.includes("--skip-desktop");
const desktopIssues = Number(flag("--desktop-issues") ?? 20_000);
const saveTarget = flag("--save");
const compareTarget = flag("--compare");

const report: AuditReport = {
  timestamp: new Date().toISOString(),
  gitSha: gitSha(),
  bundle: measureBundle(),
  sqlite: measureSqlite(10_000),
  ...(skipDesktop ? {} : { desktop: measureDesktop(desktopIssues) }),
};

const base = compareTarget ? (JSON.parse(readFileSync(snapshotPath(compareTarget), "utf8")) as AuditReport) : undefined;
printReport(report, base);

if (saveTarget) {
  const out = snapshotPath(saveTarget);
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nSaved audit snapshot to ${out}`);
}
