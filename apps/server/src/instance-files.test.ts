import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { instanceFolder, isValidInstanceName, profileDirectories } from "./instance-files";

describe("instance-files", () => {
  test("validates instance names and resolves instance folders", () => {
    expect(isValidInstanceName("work")).toBe(true);
    expect(isValidInstanceName("team_1.dev-2")).toBe(true);
    expect(isValidInstanceName("..")).toBe(false);
    expect(isValidInstanceName(".hidden")).toBe(false);
    expect(isValidInstanceName("bad name")).toBe(false);

    expect(instanceFolder("./custom/dir")).toBe(resolve("./custom/dir"));
    expect(instanceFolder("/abs/home")).toBe("/abs/home");
    expect(() => instanceFolder("personal")).toThrow(/isn't a folder path/);
  });

  test("puts the default profile at the app root and others under profiles/<id>", () => {
    expect(profileDirectories("/data", "/cache", "default")).toEqual({ dataDir: "/data", cacheDir: "/cache" });
    expect(profileDirectories("/data", "/cache", "personal")).toEqual({
      dataDir: "/data/profiles/personal",
      cacheDir: "/cache/profiles/personal",
    });
  });
});
