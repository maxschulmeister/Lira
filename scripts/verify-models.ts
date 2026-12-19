import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const TLA_VERSION = "1.7.4";
const DEFAULT_JAR_PATHS = [
  process.env.TLA2TOOLS_JAR,
  join(process.env.HOME ?? "", `.local/share/mise/installs/http-tla2tools/${TLA_VERSION}/tla2tools.jar`),
  join(process.env.HOME ?? "", ".local/share/mise/installs/http-tla2tools/latest/tla2tools.jar"),
  join(ROOT, ".cache/tla2tools.jar"),
].filter((p): p is string => Boolean(p));

function findJar(): string {
  for (const candidate of DEFAULT_JAR_PATHS) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `tla2tools.jar (${TLA_VERSION}) not found. Set TLA2TOOLS_JAR or install http-tla2tools ${TLA_VERSION}.`,
  );
}

type ModelRun = {
  name: string;
  spec: string;
  config: string;
  brokenVariants: Array<{
    name: string;
    bugFlag: string;
    expectedInvariant: string;
    pastCommit: string;
  }>;
};

const MODELS: ModelRun[] = [
  { name: "write_journal", spec: join(ROOT, "specs/write_journal.tla"), config: join(ROOT, "specs/write_journal.cfg"),
    brokenVariants: [
      { name: "ack-before-commit", bugFlag: "BUG_ACK_BEFORE_COMMIT", expectedInvariant: "AcceptedStillDurable", pastCommit: "new journal mutation" },
      { name: "lost-durable-intent", bugFlag: "BUG_LOST_INTENT", expectedInvariant: "NoDuplicateMutation", pastCommit: "new journal mutation" },
      { name: "drop-pending-bytes", bugFlag: "BUG_DROP_BYTES", expectedInvariant: "PendingUploadHasBytes", pastCommit: "new journal mutation" },
    ] },
  {
    name: "sync_protocol",
    spec: join(ROOT, "specs/sync_protocol.tla"),
    config: join(ROOT, "specs/sync_protocol.cfg"),
    brokenVariants: [
      {
        name: "stale-read-overtakes-write",
        bugFlag: "BUG_STALE_READ",
        expectedInvariant: "NoStaleReadRegression",
        pastCommit: "a0a7477c",
      },
      {
        name: "lost-answer-upload-refused",
        bugFlag: "BUG_LOST_UPLOAD_REFUSED",
        expectedInvariant: "LostAnswerNeverRefusedOrDuplicated",
        pastCommit: "83c69811",
      },
      {
        name: "cleaner-deletes-held-file",
        bugFlag: "BUG_CLEANER_DELETES_HELD",
        expectedInvariant: "CleanerNeverDeletesHeldFile",
        pastCommit: "88f44ba6",
      },
      {
        name: "fast-write-skips-answered-bump",
        bugFlag: "BUG_FAST_WRITE_NO_BUMP",
        expectedInvariant: "NoStaleReadRegression",
        pastCommit: "bf0c71c8",
      },
      {
        name: "split-create-rekey-drops-file-ownership",
        bugFlag: "BUG_REKEY_DROPS_PENDING",
        expectedInvariant: "SplitCreateKeepsPendingFiles",
        pastCommit: "dd3719a0",
      },
      {
        name: "description-base-compares-jira-raw-form",
        bugFlag: "BUG_BASE_FORM_NOT_CANONICAL",
        expectedInvariant: "NoSelfDescriptionConflict",
        pastCommit: "qa-issue-3",
      },
    ],
  },
  {
    name: "mirror_freshness",
    spec: join(ROOT, "specs/mirror_freshness.tla"),
    config: join(ROOT, "specs/mirror_freshness.cfg"),
    brokenVariants: [
      {
        name: "board-list-refresh-passes-an-issue",
        bugFlag: "BUG_CURSOR_PASSES_ISSUE",
        expectedInvariant: "NeverPassesUnshownIssue",
        pastCommit: "qa-board-1",
      },
      {
        name: "board-list-refresh-passes-a-stale-row",
        bugFlag: "BUG_CURSOR_PASSES_STALE_ROW",
        expectedInvariant: "NeverPassesUnshownRow",
        pastCommit: "v-sync-R1",
      },
      {
        name: "own-sprint-write-waits-for-a-push",
        bugFlag: "BUG_OWN_WRITE_NOT_APPLIED",
        expectedInvariant: "OwnWriteReachesCatalog",
        pastCommit: "qa-planning-4",
      },
    ],
  },
  {
    name: "inbox_marks",
    spec: join(ROOT, "specs/inbox_marks.tla"),
    config: join(ROOT, "specs/inbox_marks.cfg"),
    brokenVariants: [
      {
        name: "no-answer-rolls-back-mark",
        bugFlag: "BUG_NO_ANSWER_ROLLS_BACK",
        expectedInvariant: "NoAnswerNeverDropsMark",
        pastCommit: "8a43e557",
      },
      {
        name: "undo-resurrects-stale-read-mark",
        bugFlag: "BUG_UNDO_RESTORES_READ",
        expectedInvariant: "NoStrandedReadMark",
        pastCommit: "6e330b6b",
      },
      {
        name: "confirmed-mark-snaps-back-on-failed-refetch",
        bugFlag: "BUG_NO_CONFIRMED_PATCH",
        expectedInvariant: "ConfirmedMarkNeverSnapsBack",
        pastCommit: "bc38eacb",
      },
      {
        name: "stale-first-page-overwrites-kept-after-write",
        bugFlag: "BUG_KEPT_STALE_AFTER_WRITE",
        expectedInvariant: "KeptPageNeverPredatesWrite",
        pastCommit: "a6856cc8",
      },
    ],
  },
  {
    name: "lazy_recovery",
    spec: join(ROOT, "specs/lazy_recovery.tla"),
    config: join(ROOT, "specs/lazy_recovery.cfg"),
    brokenVariants: [
      {
        name: "raw-react-lazy-permanently-poisoned",
        bugFlag: "BUG_PERMANENT_POISON",
        expectedInvariant: "RecoversAfterReconnect",
        pastCommit: "a309814d",
      },
      {
        name: "timer-reset-causes-react19-suspense-loop",
        bugFlag: "BUG_TIMER_RESET_LOOP",
        expectedInvariant: "NoRetryLoopWhileOffline",
        pastCommit: "687b54f7",
      },
      {
        name: "media-loader-notifies-before-assign",
        bugFlag: "BUG_NOTIFY_BEFORE_ASSIGN",
        expectedInvariant: "MediaViewRendersOnceLoaded",
        pastCommit: "a309814d",
      },
    ],
  },
  {
    name: "focus_state",
    spec: join(ROOT, "specs/focus_state.tla"),
    config: join(ROOT, "specs/focus_state.cfg"),
    brokenVariants: [
      {
        name: "clear-focus-skips-dom-blur",
        bugFlag: "BUG_DOUBLE_FOCUS_OWNER",
        expectedInvariant: "SingleFocusOwnership",
        pastCommit: "focus-dom-single-owner",
      },
      {
        name: "flush-pending-steals-focus-from-layer",
        bugFlag: "BUG_FLUSH_THROUGH_LAYER",
        expectedInvariant: "ForegroundOverlayIsolation",
        pastCommit: "focus-dom-layer-guard",
      },
      {
        name: "escape-bypasses-topmost-layer",
        bugFlag: "BUG_ESCAPE_BYPASSES_LAYER",
        expectedInvariant: "ForegroundOverlayIsolation",
        pastCommit: "focus-store-escape-chain",
      },
      {
        name: "resting-hover-hijacks-keyboard-target",
        bugFlag: "BUG_HOVER_HIJACKS_KEYBOARD",
        expectedInvariant: "ActivationTargetAccuracy",
        pastCommit: "focus-store-modality-guard",
      },
      {
        name: "open-panel-leaks-shortcut-to-background-board",
        bugFlag: "BUG_PANEL_LEAKS_BACKGROUND",
        expectedInvariant: "ActivationTargetAccuracy",
        pastCommit: "focus-store-panel-precedence",
      },
      {
        name: "menu-to-dialog-handoff-drops-return-target",
        bugFlag: "BUG_HANDOFF_LOSES_RETURN",
        expectedInvariant: "FocusRestoration",
        pastCommit: "focus-store-layer-handoff",
      },
      {
        name: "restore-strands-focus-on-filtered-out-item",
        bugFlag: "BUG_RESTORE_STALE_HIDDEN",
        expectedInvariant: "SingleFocusOwnership",
        pastCommit: "focus-store-visibility-check",
      },
      {
        name: "layer-close-clobbers-explicit-action-focus",
        bugFlag: "BUG_RESTORE_CLOBBERS_ACTION",
        expectedInvariant: "FocusRestoration",
        pastCommit: "focus-dom-revision-guard",
      },
      {
        name: "filter-leaves-hover-on-hidden-card",
        bugFlag: "BUG_STALE_HOVER_ON_FILTER",
        expectedInvariant: "SingleFocusOwnership",
        pastCommit: "60b596a4",
      },
      {
        name: "layer-close-keeps-hidden-action-focus",
        bugFlag: "BUG_MOVED_ACTION_STALE_VISIBLE",
        expectedInvariant: "SingleFocusOwnership",
        pastCommit: "60b596a4",
      },
      {
        name: "second-picker-returns-to-first-pickers-row",
        bugFlag: "BUG_PICKER_TRIGGER_STALE",
        expectedInvariant: "FocusRestoration",
        pastCommit: "qa-week-v-ui-F5",
      },
      {
        name: "picker-close-strands-filtered-card",
        bugFlag: "BUG_PICKER_STALE_HIDDEN",
        expectedInvariant: "SingleFocusOwnership",
        pastCommit: "d2cbf652",
      },
    ],
  },
];

function findJava(): string {
  const fromEnv = process.env.JAVA_HOME && join(process.env.JAVA_HOME, "bin/java");
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  try {
    if (Bun.spawnSync(["java", "-version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0) return "java";
  } catch {}
  const miseRoot = join(process.env.HOME ?? "", ".local/share/mise/installs/java");
  if (existsSync(miseRoot)) {
    for (const entry of readdirSync(miseRoot).sort().reverse()) {
      for (const rel of ["Contents/Home/bin/java", "bin/java"]) {
        const candidate = join(miseRoot, entry, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return "java";
}

const JAVA = findJava();

/** One TLC run in its own directory (its own state queue), so every run can go at once. */
async function runTlc(jar: string, spec: string, config: string, workdir: string) {
  mkdirSync(workdir);
  copyFileSync(spec, join(workdir, basename(spec)));
  copyFileSync(config, join(workdir, basename(config)));
  const proc = Bun.spawn(
    [
      JAVA,
      // Each model checks in well under a second: JVM startup is most of a run, so start lean (one GC thread, C1 only).
      "-XX:+UseParallelGC",
      "-XX:ParallelGCThreads=1",
      "-XX:TieredStopAtLevel=1",
      // TLC unpacks its standard modules (Integers.tla …) into the temp dir: a shared one races between runs.
      `-Djava.io.tmpdir=${workdir}`,
      "-cp",
      jar,
      "tlc2.TLC",
      "-workers",
      "1",
      "-cleanup",
      "-metadir",
      join(workdir, "states"),
      "-config",
      basename(config),
      basename(spec),
    ],
    { stdout: "pipe", stderr: "pipe", cwd: workdir },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: stdout + stderr };
}

/** Runs `jobs` with at most one per core, in order of submission. */
async function pool<T>(jobs: Array<() => Promise<T>>, limit = availableParallelism()) {
  const results: T[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await jobs[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return results;
}

const proveBugs = process.argv.includes("--prove-bugs");
const jar = findJar();
const workdir = mkdtempSync(join(tmpdir(), "lira-tlc-"));

type Check = { model: ModelRun; variant?: ModelRun["brokenVariants"][number] };
const checks: Check[] = MODELS.flatMap((model) => [
  { model },
  ...(proveBugs ? model.brokenVariants.map((variant) => ({ model, variant })) : []),
]);

try {
  // Every model and every replayed bug at once; the report below keeps the sequential order.
  const results = await pool(
    checks.map(({ model, variant }, i) => () => {
      const dir = join(workdir, String(i));
      if (!variant) return runTlc(jar, model.spec, model.config, dir);
      const baseCfg = readFileSync(model.config, "utf8");
      const brokenCfg = baseCfg.replace(new RegExp(`${variant.bugFlag}\\s*=\\s*FALSE`), `${variant.bugFlag} = TRUE`);
      if (brokenCfg === baseCfg) throw new Error(`Could not toggle ${variant.bugFlag} in ${model.config}`);
      const brokenCfgPath = join(workdir, `${model.name}_${variant.name}.cfg`);
      writeFileSync(brokenCfgPath, brokenCfg);
      return runTlc(jar, model.spec, brokenCfgPath, dir);
    }),
  );
  checks.forEach(({ model, variant }, i) => {
    const res = results[i]!;
    if (!variant) {
      const statesMatch = res.output.match(/(\d+) states generated, (\d+) distinct states found/);
      if (res.code !== 0) {
        console.error(`FAIL ${model.name} (exit ${res.code}):\n${res.output}`);
        process.exit(1);
      }
      console.log(`PASS ${model.name}: ${statesMatch ? `${statesMatch[2]} distinct states checked` : "ok"}`);
      return;
    }
    if (res.code === 0 || !res.output.includes(`Invariant ${variant.expectedInvariant} is violated`)) {
      console.error(
        `FAIL red-proof ${model.name}/${variant.name} (commit ${variant.pastCommit}): expected ${variant.expectedInvariant} violation.\n${res.output}`,
      );
      process.exit(1);
    }
    console.log(
      `PROVEN RED ${model.name}/${variant.name} (replays ${variant.pastCommit}): TLC caught ${variant.expectedInvariant}`,
    );
  });
} finally {
  rmSync(workdir, { recursive: true, force: true });
}
