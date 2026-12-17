import { isHandoff, readSettings, redirectRules } from "./rules.js";

const handoffUrl = chrome.runtime.getURL("handoff.html");
const settings = async () => readSettings(await chrome.storage.sync.get(null));

async function applyRules() {
  const current = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: current.map((rule) => rule.id),
    addRules: redirectRules(await settings(), handoffUrl),
  });
}

chrome.runtime.onInstalled.addListener(() => void applyRules());
chrome.runtime.onStartup.addListener(() => void applyRules());
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "sync") void applyRules();
});

/** Tabs showing the desktop hand-off page. Once the desktop app takes focus, each goes back to where it was, or closes
 *  when the link opened it. A tab left alone (the app never opened) keeps its "Open in this tab" link. */
const handoffs = new Set();
chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.status !== "complete" || !tab.url) return;
  if (isHandoff(tab.url, handoffUrl)) handoffs.add(tabId);
  else handoffs.delete(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => handoffs.delete(tabId));
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) return;
  for (const tabId of handoffs) {
    handoffs.delete(tabId);
    chrome.tabs.goBack(tabId).catch(() => chrome.tabs.remove(tabId).catch(() => {}));
  }
});
