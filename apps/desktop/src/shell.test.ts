import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { externalWebUrl, isAppRoutePath } from "@lira/contracts/desktop-bridge";
import { isTrustedSender } from "./ipc";
import { argvRoute, linkRoute } from "./links";
import { applicationMenu, claimedAccelerators } from "./menu";
import { backendRestartDelay, rendererReload, windowRecovery } from "./recovery";
import { DEFAULT_WINDOW_SIZE, fitsDisplay, initialBounds, parseWindowState } from "./window-state";

describe("OS links", () => {
  test("issue and open links map to validated app routes", () => {
    expect(linkRoute("lira://issue/SYN-12", "lira")).toBe("/issue/SYN-12");
    expect(linkRoute("lira://open/board/1", "lira")).toBe("/board/1");
    expect(linkRoute("lira://open/p/personal/inbox?tab=all", "lira")).toBe("/p/personal/inbox?tab=all");
    expect(linkRoute("lira://open", "lira")).toBe("/");
    expect(argvRoute(["/Applications/Lira.app/Contents/MacOS/Lira", "--flag", "lira://issue/AB-1"], "lira"))
      .toBe("/issue/AB-1");
  });

  test("the serving host, other schemes and anything outside the app's routes are refused", () => {
    for (const link of [
      "lira://app/board/1",
      "lira-dev://issue/SYN-1",
      "lira://issue/syn-1",
      "lira://issue/SYN-1/../../x",
      "lira://issue/SYN-1?x=1",
      "lira://open/api/issues",
      "lira://open/.well-known/lira/readiness",
      "lira://open/board/%2e%2e/api",
      "lira://open/board/1#frag",
      "lira://user@open/board/1",
      "lira://evil/board/1",
      "https://example.com/board/1",
    ]) expect(linkRoute(link, "lira")).toBeUndefined();
    expect(argvRoute(["--inspect", "lira://app/x"], "lira")).toBeUndefined();
  });

  test("app route paths", () => {
    for (const path of ["/", "/board/1", "/inbox", "/issue/SYN-1/a-slug", "/p/personal", "/p/personal/epics", "/view/new"]) {
      expect(isAppRoutePath(path)).toBe(true);
    }
    for (const path of ["board/1", "//evil.example", "/api/issues", "/sw.js", "/p/Bad/inbox", "/board/../api", "/board\\1", "/a b", "/inbox#x"]) {
      expect(isAppRoutePath(path)).toBe(false);
    }
  });

  test("openExternal takes only credential-free http(s) URLs", () => {
    expect(externalWebUrl("https://site.atlassian.net/browse/SYN-1")).toBe("https://site.atlassian.net/browse/SYN-1");
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "lira://app/", "https://u:p@example.com", "mailto:a@b.c", 42]) {
      expect(externalWebUrl(url)).toBeUndefined();
    }
  });
});

describe("IPC sender guard", () => {
  const mainFrame = { url: "lira://app/board/1" };
  const webContents = { mainFrame };
  const window = { webContents, isDestroyed: () => false };
  test("answers the app window's main frame on the app origin", () => {
    expect(isTrustedSender({ sender: webContents, senderFrame: mainFrame }, window, "lira://app")).toBe(true);
  });
  test("rejects subframes, other windows, a main frame moved off-origin and a destroyed window", () => {
    expect(isTrustedSender({ sender: webContents, senderFrame: { url: "lira://app/x" } }, window, "lira://app")).toBe(false);
    expect(isTrustedSender({ sender: { mainFrame }, senderFrame: mainFrame }, window, "lira://app")).toBe(false);
    const moved = { url: "data:text/html,<script>desktopBridge.serverInfo()</script>" };
    expect(isTrustedSender({ sender: { mainFrame: moved }, senderFrame: moved }, { webContents: { mainFrame: moved }, isDestroyed: () => false }, "lira://app")).toBe(false);
    expect(isTrustedSender({ sender: webContents, senderFrame: null }, window, "lira://app")).toBe(false);
    expect(isTrustedSender({ sender: webContents, senderFrame: mainFrame }, { webContents, isDestroyed: () => true }, "lira://app")).toBe(false);
    expect(isTrustedSender({ sender: webContents, senderFrame: mainFrame }, undefined, "lira://app")).toBe(false);
  });
});

describe("window bounds", () => {
  const display = { x: 0, y: 0, width: 1512, height: 982 };
  const second = { x: 1512, y: -200, width: 2560, height: 1440 };
  test("saved bounds are restored only when they fit a connected display", () => {
    const saved = { x: 100, y: 50, width: 1200, height: 800 };
    expect(initialBounds(saved, [display])).toEqual(saved);
    expect(initialBounds({ x: 1600, y: 0, width: 1200, height: 800 }, [display, second])).toEqual({ x: 1600, y: 0, width: 1200, height: 800 });
    expect(initialBounds({ x: 1600, y: 0, width: 1200, height: 800 }, [display])).toBe(DEFAULT_WINDOW_SIZE);
    expect(initialBounds({ x: 1000, y: 0, width: 1200, height: 800 }, [display, second])).toBe(DEFAULT_WINDOW_SIZE);
    expect(initialBounds(undefined, [display])).toBe(DEFAULT_WINDOW_SIZE);
    expect(initialBounds(saved, [])).toBe(DEFAULT_WINDOW_SIZE);
  });
  test("first launch and a disconnected monitor respect the primary work area", () => {
    const laptop = { x: 0, y: 32, width: 1366, height: 696 };
    expect(initialBounds(undefined, [laptop, second])).toEqual({ width: 1280, height: 696 });
    expect(initialBounds(second, [laptop])).toEqual({ width: 1280, height: 696 });
    expect(initialBounds(undefined, [{ ...laptop, width: 1024 }])).toEqual({ width: 1024, height: 696 });
  });
  test("a window snapped one pixel past an edge still fits", () => {
    expect(fitsDisplay({ x: -1, y: 0, width: 1513, height: 982 }, display)).toBe(true);
    expect(fitsDisplay({ x: -2, y: 0, width: 1513, height: 982 }, display)).toBe(false);
  });
  test("the state file tolerates garbage and drops undersized bounds", () => {
    expect(parseWindowState("not json")).toEqual({ maximized: false });
    expect(parseWindowState(JSON.stringify({ bounds: { x: 1, y: 2, width: 100, height: 100 }, maximized: true })))
      .toEqual({ bounds: undefined, maximized: true });
    expect(parseWindowState(JSON.stringify({ bounds: { x: 1.4, y: 2, width: 900, height: 700 }, maximized: "yes" })))
      .toEqual({ bounds: { x: 1, y: 2, width: 900, height: 700 }, maximized: false });
  });
});

describe("recovery backoff", () => {
  test("a crashed renderer reloads after 500 ms, three times a minute, then waits for the oldest attempt to age out", () => {
    let history: number[] = [];
    const delays: number[] = [];
    for (const now of [0, 1_000, 2_000, 3_000]) {
      const plan = rendererReload(history, now);
      history = plan.history;
      delays.push(plan.delay);
    }
    expect(delays.slice(0, 3)).toEqual([500, 500, 500]);
    // The fourth crash in a minute waits until the first reload (at 500 ms) is 60 s old.
    expect(delays[3]).toBe(500 + 60_000 - 3_000);
    expect(rendererReload(history, 200_000).delay).toBe(500);
  });
  test("the sidecar restarts after 500 ms, doubling to a 10 s cap", () => {
    expect([0, 1, 2, 3, 4, 5, 10].map(backendRestartDelay)).toEqual([500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
  });
});

describe("application menu", () => {
  const template = (platform: NodeJS.Platform, development: boolean) =>
    applicationMenu({ appName: "Lira", platform, development, contents: () => {}, zoom: () => {}, settings: () => {}, help: () => {} });

  test("keeps T3's app/edit/view/window/help menus and DevTools only in development", () => {
    expect(template("darwin", false).map((item) => item.label ?? item.role)).toEqual(["Lira", "File", "Edit", "View", "windowMenu", "help"]);
    expect(claimedAccelerators(template("darwin", false)).some((accelerator) => accelerator.endsWith("+I"))).toBe(false);
    expect(claimedAccelerators(template("darwin", true))).toContain("Alt+Mod+I");
  });

  test("Check for Updates… sits under About when the build has an updater", () => {
    let checked = 0;
    const menu = applicationMenu({ appName: "Lira", platform: "darwin", development: false, contents: () => {}, zoom: () => {}, settings: () => {}, help: () => {}, checkForUpdates: () => void checked++ });
    const appItems = menu[0]!.submenu as { label?: string; role?: string; click?: () => void }[];
    expect(appItems.slice(0, 2).map((item) => item.label ?? item.role)).toEqual(["about", "Check for Updates…"]);
    appItems[1]!.click?.();
    expect(checked).toBe(1);
    expect(JSON.stringify(template("darwin", false))).not.toContain("Check for Updates");
  });

  test("Settings… opens Preferences with ⌘, from the app menu on macOS and the File menu elsewhere", () => {
    let opened = 0;
    for (const [platform, menuLabel] of [["darwin", "Lira"], ["linux", "File"]] as const) {
      const menu = applicationMenu({ appName: "Lira", platform, development: false, contents: () => {}, zoom: () => {}, settings: () => void opened++, help: () => {} });
      const items = menu.find((item) => item.label === menuLabel)!.submenu as { label?: string; accelerator?: string; click?: () => void }[];
      const item = items.find((entry) => entry.label === "Settings…")!;
      expect(item.accelerator).toBe("CmdOrCtrl+,");
      item.click?.();
    }
    expect(opened).toBe(2);
  });

  test("claims no key the web app binds", () => {
    const web = resolve(import.meta.dir, "../../web/src");
    const files = readdirSync(web, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."));
    const hotkeys = new Set<string>();
    for (const file of files) {
      for (const match of readFileSync(join(web, file), "utf8").matchAll(/hotkey: "([^"]+)"/g)) hotkeys.add(match[1]!.toLowerCase());
    }
    expect(hotkeys.has("mod+k")).toBe(true);
    const normalize = (accelerator: string) => accelerator.toLowerCase().split("+").sort().join("+");
    const bound = new Set([...hotkeys].map(normalize));
    for (const platform of ["darwin", "linux"] as const) {
      for (const accelerator of claimedAccelerators(template(platform, true))) expect(bound.has(normalize(accelerator))).toBe(false);
    }
  });
});

test("backend recovery retries a failed page once and never reloads a repaired or closed window", () => {
  let loads = 0;
  const recovery = windowRecovery(() => loads++);
  recovery.failed();
  recovery.failed();
  recovery.retry();
  recovery.retry();
  expect(loads).toBe(1);
  recovery.failed();
  recovery.loaded();
  recovery.retry();
  expect(loads).toBe(1);
  recovery.crashed();
  recovery.cancel();
  recovery.retry();
  expect(loads).toBe(1);
});
