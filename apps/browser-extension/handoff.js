import { BYPASS, ISSUE_URLS, readSettings } from "./rules.js";

// DNR carries the Jira URL raw and last, including its own query parameters.
const raw = location.href.slice(location.href.indexOf("?url=") + 5);
if (ISSUE_URLS.some((pattern) => new RegExp(pattern, "i").test(raw)) && !new RegExp(BYPASS, "i").test(raw)) {
  const app = `lira://jira?url=${encodeURIComponent(raw)}`;
  document.getElementById("desktop").href = app;
  const settings = readSettings(await chrome.storage.sync.get(null));
  document.getElementById("browser").href = `${settings.server}/open?url=${encodeURIComponent(raw)}`;
  location.href = app;
}
