# Lira Links

A Chrome extension that opens Jira issue links in Lira instead of Jira: from Slack, email, docs, anywhere that opens
them in the browser.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Click the extension's toolbar icon to choose where issues open:
   - **The desktop app**: the first time, Chrome asks to open Lira. Tick "Always allow". The tab goes back, or
     closes, once the app has the issue.
   - **A browser tab**: the issue opens in Lira's web app in that tab.

Desktop mode launches Lira directly, including when it is quit, and requires a desktop build with extension link support. Reload the extension after updating its files. The server address is used for browser mode and the browser fallback; it defaults to `http://127.0.0.1:4747`, the installed Lira.

## What it opens

Issue links only: `/browse/KEY`, `/jira/<product>/.../issues/KEY`, and boards with `selectedIssue=KEY`. Boards, filters
and Confluence pages stay in Jira, and so does a link to a site no Lira workspace connects. Lira's own
"Open in Jira" links carry `lira_web=1` and stay in Jira.
