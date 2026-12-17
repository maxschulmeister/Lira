# Relations and watchers

A user links two issues (`related to`, `blocked by`, `blocking`), removes the link, and subscribes or unsubscribes as a watcher. Jira updates `issuelinks` on both issues and `watches` on the issue.

## Sub-features

- `relation-link`: link an issue with `m r` (related), `m b` (blocked by), or `m x` (blocking).
- `relation-unlink`: remove a link via its `Remove relation` button or `Issue options` › `Remove`.
- `watcher-toggle`: toggle watching with `⇧S` or the `Subscribe` / `Unsubscribe` button.

## How to get to it (user POV)

- Open an issue, hover `Issue title` (so shortcuts target the open issue), then press `m` followed by `r`, `b`, or `x`.
- Press `⇧S` or click `Subscribe` / `Unsubscribe` in the issue panel.

## Driving it with browse (real Jira)

Preconditions:

- `verify.sh doctor` passes, and SAM1-9 is open.
- Record Jira first: `verify.sh jira '/rest/api/3/issue/SAM1-9?fields=issuelinks,watches' > $D/relations-before.json`.

- **Link.** Hover `Issue title`, press `m` then `r`. Wait for dialog `Issue relations`, type `SAM1-8`, pause 300 ms for filtering, and press `Enter`. Wait for link `Develop Transaction History Feature` (exact) inside `complementary` and for `Jira save status` to read `Saved to Jira`.
- **Read back and reload.** Confirm `verify.sh jira '/rest/api/3/issue/SAM1-9?fields=issuelinks'` lists the link to `SAM1-8`. Reload and confirm the link stays visible.
- **Unlink (cleanup).** Hover link `Develop Transaction History Feature`, click button `Remove relation`, wait for the link to disappear and for `Saved to Jira`. Confirm `verify.sh jira '/rest/api/3/issue/SAM1-9?fields=issuelinks'` has no leftover link.
- **Toggle watcher and put back.** Hover `Issue title`, press `Shift+S`, wait for `Saved to Jira`, and confirm the watcher button flipped (`Subscribe` or `Unsubscribe`) and `verify.sh jira '/rest/api/3/issue/SAM1-9?fields=watches'` reflects the change. Press `Shift+S` again, wait for `Saved to Jira`, and confirm `watches.isWatching` matches `$D/relations-before.json`.

## Gotchas

- Hover `Issue title` before pressing `m r` or `Shift+S` in side-panel mode so shortcuts target the open issue instead of a hovered board card behind it.
- Sub-issue parent changes require a subtask issue type on the Jira project.
