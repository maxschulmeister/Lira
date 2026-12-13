import { describe, expect, test } from "bun:test";
import { decide, readWorkspace } from "./check-changed";

const packages = readWorkspace();

describe("check:changed workspace graph", () => {
  test("a shared module affects every package that depends on it, directly or not", () => {
    const decision = decide(["packages/shared/src/compare.ts"], packages);
    expect(decision.affected).toEqual(["@lira/desktop", "@lira/server", "@lira/shared", "@lira/web"]);
    expect(decision.everything).toBe(false);
  });

  test("a desktop-only change affects only the desktop", () => {
    expect(decide(["apps/desktop/src/links.ts"], packages).affected).toEqual(["@lira/desktop"]);
  });

  test("root scripts belong to the root, and build inputs to the package that builds from them", () => {
    const decision = decide(["scripts/import.ts", "build.ts"], packages);
    expect(decision.rootFiles).toEqual(["scripts/import.ts", "build.ts"]);
    expect(decision.affected).toEqual(["@lira/desktop", "@lira/server", "@lira/web"]);
  });

  test("repo-wide inputs affect everything and docs affect nothing", () => {
    expect(decide(["bun.lock"], packages)).toMatchObject({ everything: true, affected: packages.map((pkg) => pkg.name).sort() });
    expect(decide(["docs/notes.md", "README.md"], packages)).toEqual({ affected: [], everything: false, rootFiles: [], inert: ["docs/notes.md", "README.md"] });
  });
});
