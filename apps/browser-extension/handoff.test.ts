import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { BYPASS, ISSUE_URLS, readSettings } from "./rules.js";

const source = (await Bun.file(new URL("handoff.js", import.meta.url)).text()).replace(/^import .*;\n/, "");

test("the extension launches the desktop protocol without fetching a server", async () => {
  const jira = "https://sandbox.atlassian.net/browse/SYN-1?focusedCommentId=42&x=y";
  const location = { href: `chrome-extension://test/handoff.html?url=${jira}` };
  const links = { desktop: { href: "" }, browser: { href: "" } };
  await runInNewContext(`(async () => { ${source} })()`, {
    BYPASS, ISSUE_URLS, readSettings, location,
    document: { getElementById: (id: keyof typeof links) => links[id] },
    chrome: { storage: { sync: { get: async () => ({ server: "http://127.0.0.1:62999" }) } } },
  });
  expect(location.href).toBe(`lira://jira?url=${encodeURIComponent(jira)}`);
  expect(links.desktop.href).toBe(location.href);
  expect(links.browser.href).toBe(`http://127.0.0.1:62999/open?url=${encodeURIComponent(jira)}`);
});

test("a foreign URL cannot launch the app through the public handoff page", async () => {
  const location = { href: "chrome-extension://test/handoff.html?url=https://evil.example/browse/SYN-1" };
  const original = location.href;
  await runInNewContext(`(async () => { ${source} })()`, { BYPASS, ISSUE_URLS, readSettings, location });
  expect(location.href).toBe(original);
});
