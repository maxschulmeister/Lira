# Web links

A user attaches a web link to an issue and removes it. Jira stores each link as a remote link on the issue.

## Sub-features

- `weblink-add`: add a URL with `Control+l` or `Issue options` › `Add link…`.
- `weblink-remove`: remove a link from the `Resources` section via its options menu.

## How to get to it (user POV)

- Open an issue, then press `Control+l` or click `Issue options` › `Add link…`.
- Hover an existing link in `Resources`, click its options button, and choose `Remove…`.

## Driving it with browse (real Jira)

Preconditions:

- `verify.sh doctor` passes, and SAM1-9 is open with focus outside the description editor (hover `Issue title`).
- Record Jira first: `verify.sh jira '/rest/api/3/issue/SAM1-9/remotelink' > $D/remotelinks-before.json`.

- **Add.** Press `Control+l` (or click `Issue options` › `Add link…`). Wait for dialog `Add link`, fill textbox `URL` (exact) with `https://example.com/handbook`, and click button `Add link`.
- **Verify and reload.** Wait for region `Resources` to show the link and for `Jira save status` to read `Saved to Jira`. Confirm `verify.sh jira '/rest/api/3/issue/SAM1-9/remotelink'` includes `https://example.com/handbook`. Reload and confirm the link stays in `Resources`.
- **Remove (cleanup).** Hover the link in `Resources`, click button `/Options for https:\/\/example\.com\/handbook/`, click `menuitem` `Remove…`, then in dialog `Remove this link from the issue?` click `Remove`. Wait for `Saved to Jira`. Confirm `verify.sh jira '/rest/api/3/issue/SAM1-9/remotelink'` matches `$D/remotelinks-before.json`.

## Gotchas

- Assert removal on the specific `link` inside `Resources` (and via `/remotelink` in Jira), not on `Resources` region count alone.
- Dismiss any open menu with `Escape` before invoking `Control+l` so the shortcut reaches the issue view.
