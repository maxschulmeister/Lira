import { expect, test } from "bun:test";
import { commentRoute, DESKTOP_LINK_SCHEME } from "@lira/contracts/desktop-bridge";
import { linkRoute } from "./links";

test("the server's desktop hand-off link opens the issue at its comment", () => {
  const route = linkRoute(`${DESKTOP_LINK_SCHEME}://open/p/personal/issue/PER-7?comment=10042`, DESKTOP_LINK_SCHEME);
  expect(route).toBe("/p/personal/issue/PER-7?comment=10042");
  expect(commentRoute(route!)).toBe("/p/personal/issue/PER-7#comment-10042");
  expect(commentRoute("/issue/VB-1")).toBe("/issue/VB-1");
  expect(commentRoute("/issue/VB-1?comment=x")).toBe("/issue/VB-1?comment=x");
});
