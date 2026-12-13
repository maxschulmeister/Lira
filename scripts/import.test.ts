import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { runImport } from "./import";

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** An old layout: settings and the token in config, cache in the cache sibling, user.db in the data sibling. */
function oldLayout(base: string) {
  const home = join(base, "home");
  const config = join(home, ".config/lira/instances/work");
  const cache = join(home, ".cache/lira/instances/work");
  const data = join(home, ".local/share/lira/instances/work");
  write(join(config, "settings.json"), JSON.stringify({ site: "https://work.example.test", boards: [1], writes: false }));
  write(join(config, "credentials.env"), 'JIRA_EMAIL="work@example.test"\nJIRA_TOKEN="fixture-token"\n');
  write(join(config, "drafts/draft-1.json"), '{"summary":"unsent"}');
  write(join(cache, "cache.db"), "fixture cache");
  write(join(cache, "trips.jsonl"), '{"at":1}\n');
  write(join(data, "user.db"), "fixture user views");
  return { home, config, cache, data };
}

function filesUnder(dir: string, base = dir): Map<string, string> {
  const files = new Map<string, string>();
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) for (const [name, text] of filesUnder(path, base)) files.set(name, text);
    else if (entry.isFile()) files.set(relative(base, path), readFileSync(path, "utf8"));
  }
  return files;
}

describe("bun run import", () => {
  test("--dry-run prints every file and changes nothing", async () => {
    const base = mkdtempSync(join(tmpdir(), "lira-import-dry-"));
    const old = oldLayout(base);
    const root = join(base, "new");
    const lines: string[] = [];
    try {
      const before = filesUnder(old.home);
      const result = await runImport({
        from: old.config,
        root,
        dryRun: true,
        homeDir: old.home,
        env: {},
        log: (line) => lines.push(line),
      });

      expect(result).toEqual({ copied: 0, skipped: 0, credentials: 0 });
      const settingsLine = lines.find((line) => line.includes("settings.json"));
      expect(settingsLine).toBeDefined();
      expect(settingsLine!).toStartWith("copy ");
      expect(settingsLine!).toContain("-> ");
      expect(settingsLine!).toMatch(/\(\d+ bytes\)$/);
      expect(lines.join("\n")).toContain("credentials.env ->");
      expect(lines.join("\n")).toContain("Nothing changed.");
      expect(existsSync(root)).toBe(false);
      expect(filesUnder(old.home)).toEqual(before);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("copies a full old layout into the new roots and stores the token", async () => {
    const base = mkdtempSync(join(tmpdir(), "lira-import-full-"));
    const old = oldLayout(base);
    const root = join(base, "new");
    const cacheRoot = join(base, "new-cache");
    try {
      const before = filesUnder(old.home);
      const result = await runImport({
        from: old.config,
        name: "Work workspace",
        root,
        cacheRoot,
        homeDir: old.home,
        env: {},
        log: () => {},
      });

      expect(result.copied).toBeGreaterThan(0);
      expect(JSON.parse(readFileSync(join(root, "settings.json"), "utf8"))).toEqual({
        name: "Work workspace",
        site: "https://work.example.test",
        boards: [1],
        writes: false,
      });
      expect(readFileSync(join(root, "user.db"), "utf8")).toBe("fixture user views");
      expect(readFileSync(join(root, "drafts/draft-1.json"), "utf8")).toBe('{"summary":"unsent"}');
      expect(readFileSync(join(cacheRoot, "cache.db"), "utf8")).toBe("fixture cache");
      expect(readFileSync(join(cacheRoot, "trips.jsonl"), "utf8")).toBe('{"at":1}\n');
      expect(readFileSync(join(root, "credentials.env"), "utf8")).toContain('JIRA_TOKEN="fixture-token"');
      expect(statSync(join(root, "credentials.env")).mode & 0o777).toBe(0o600);

      // The source is left exactly as it was.
      expect(filesUnder(old.home)).toEqual(before);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a repeated import changes nothing", async () => {
    const base = mkdtempSync(join(tmpdir(), "lira-import-repeat-"));
    const old = oldLayout(base);
    const root = join(base, "new");
    const cacheRoot = join(base, "new-cache");
    try {
      const first = await runImport({ from: old.config, root, cacheRoot, homeDir: old.home, env: {}, log: () => {} });
      expect(first.copied).toBeGreaterThan(0);

      const lines: string[] = [];
      const second = await runImport({
        from: old.config,
        root,
        cacheRoot,
        homeDir: old.home,
        env: {},
        log: (line) => lines.push(line),
      });
      expect(second.copied).toBe(0);
      expect(lines.filter((line) => line.startsWith("copy "))).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a second --from becomes a profile and leaves the default's credentials file alone", async () => {
    const base = mkdtempSync(join(tmpdir(), "lira-import-profiles-"));
    const work = join(base, "instances/work");
    const personal = join(base, "instances/personal");
    write(join(work, "settings.json"), JSON.stringify({ site: "work" }));
    write(join(work, "credentials.env"), 'JIRA_EMAIL="work@example.test"\nJIRA_TOKEN="work-token"\n');
    write(join(personal, "settings.json"), JSON.stringify({ site: "personal" }));
    write(join(personal, "credentials.env"), 'JIRA_EMAIL="personal@example.test"\nJIRA_TOKEN="personal-token"\n');
    const root = join(base, "new");
    const cacheRoot = join(base, "new-cache");
    const profile = join(root, "profiles/personal");
    const token = (dir: string) => readFileSync(join(dir, "credentials.env"), "utf8").match(/JIRA_TOKEN="([^"]+)"/)?.[1];
    try {
      const first = await runImport({ from: work, name: "Contentstack", root, cacheRoot, homeDir: base, env: {}, log: () => {} });
      expect(first.credentials).toBe(1);
      expect(JSON.parse(readFileSync(join(root, "settings.json"), "utf8"))).toEqual({ name: "Contentstack", site: "work" });
      expect(token(root)).toBe("work-token");

      const second = await runImport({ from: personal, name: "Personal", root, cacheRoot, homeDir: base, env: {}, log: () => {} });
      expect(second.credentials).toBe(1);
      expect(JSON.parse(readFileSync(join(profile, "settings.json"), "utf8"))).toEqual({ name: "Personal", site: "personal" });
      // The default keeps its own settings and its own pair: the personal import cannot take them over.
      expect(JSON.parse(readFileSync(join(root, "settings.json"), "utf8"))).toEqual({ name: "Contentstack", site: "work" });
      expect(token(root)).toBe("work-token");
      expect(token(profile)).toBe("personal-token");
      // A source that already has a private record (a newer layout) never has it copied as a plain file.
      write(join(personal, "secrets", "jira-credential.json"), '{"version":1}');
      await runImport({ from: personal, name: "Personal", root, cacheRoot, homeDir: base, env: {}, log: () => {} });
      expect(existsSync(join(profile, "secrets"))).toBe(false);
      expect(statSync(join(profile, "credentials.env")).mode & 0o777).toBe(0o600);
      // Never a private record: that is written only by setup's validated import.
      expect(existsSync(join(root, "secrets"))).toBe(false);

      // Repeating the personal import stays in its profile instead of making a twin or a new default.
      const third = await runImport({ from: personal, name: "Personal", root, cacheRoot, homeDir: base, env: {}, log: () => {} });
      expect(third.copied).toBe(0);
      expect(readdirSync(join(root, "profiles")).sort()).toEqual(["personal"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a profile that already has a private record gets no plain credentials copy", async () => {
    const base = mkdtempSync(join(tmpdir(), "lira-import-record-"));
    const old = oldLayout(base);
    const root = join(base, "new");
    try {
      write(join(root, "secrets", "jira-credential.json"), '{"version":1}');
      const result = await runImport({ from: old.config, root, cacheRoot: join(base, "new-cache"), homeDir: old.home, env: {}, log: () => {} });
      expect(result.credentials).toBe(0);
      expect(existsSync(join(root, "credentials.env"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("an interrupted import resumes and leaves no temp files", async () => {
    const base = mkdtempSync(join(tmpdir(), "lira-import-interrupt-"));
    const old = oldLayout(base);
    const root = join(base, "new");
    const cacheRoot = join(base, "new-cache");
    try {
      await expect(
        runImport({
          from: old.config,
          root,
          cacheRoot,
          homeDir: old.home,
          env: {},
          log: () => {},
          onFileCopied: (destination) => {
            if (destination.endsWith("draft-1.json")) throw new Error("interrupted");
          },
        }),
      ).rejects.toThrow("interrupted");

      const resumed = await runImport({ from: old.config, root, cacheRoot, homeDir: old.home, env: {}, log: () => {} });
      expect(resumed.copied).toBeGreaterThan(0);
      expect(readFileSync(join(root, "drafts/draft-1.json"), "utf8")).toBe('{"summary":"unsent"}');
      expect(readFileSync(join(cacheRoot, "cache.db"), "utf8")).toBe("fixture cache");
      expect(readFileSync(join(root, "credentials.env"), "utf8")).toContain('JIRA_TOKEN="fixture-token"');
      expect([...filesUnder(root).keys(), ...filesUnder(cacheRoot).keys()].filter((name) => name.includes(".import-"))).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
