# Create and delete issues

A user creates an issue from the board or keyboard, sees it land in its column and in Jira, and deletes it after confirming.

## Sub-features

- `issue-create`: open the composer with `c`, `New issue`, or a column's `New issue in <Status>`, set title, description, and properties, then submit.
- `issue-delete-cancel`: trigger delete with `⌘⌫` or `Issue options` › `Delete`, then choose `Cancel` to keep the issue.
- `issue-delete`: confirm `Delete` to remove the issue from the board and from Jira.

## How to get to it (user POV)

- Press `c` on a board, or click `New issue` in the sidebar, header, or column header (`New issue in <Status>`).
- Open an issue and press `⌘⌫`, or click `Issue options` › `Delete`.

## Driving it with browse (real Jira)

Preconditions:

- `verify.sh doctor` passes, and the tab is on `/board/1/all` in board layout.

- **Create.** Press `c`. Wait for dialog `Create issue`. Fill textbox `Issue title` (exact) with a unique title such as `Verify map smoke issue`, click textbox `Issue description` and type a note, click button `/^Status:/` and pick `menuitem` `/^In Progress/`, then click `Create issue`.
- **Wait for Jira key and save.** Wait for a `row` matching the title in `grid` `In Progress` and for `Jira save status` to read `Saved to Jira`. Read the assigned `SAM1-<N>` key from the row (replacing the temporary key).
- **Read back and reload.** Confirm `verify.sh jira '/rest/api/3/issue/SAM1-<N>?fields=summary,status,description'` holds the title, status `In Progress`, and description. Reload and confirm the row stays in `grid` `In Progress`.
- **Cancel delete.** Click the card title to open the issue, hover `Issue title` so shortcuts target the open issue, and press `Meta+Backspace`. Wait for dialog `/^Delete.*SAM1-<N>/`, then click `Cancel`. Confirm the dialog closes and the issue remains open.
- **Delete (cleanup).** Click `Issue options` › `menuitem` `Delete` › dialog button `Delete` (exact). Wait for `Saved to Jira`. Reload and confirm the title count is `0`. Confirm `verify.sh jira '/rest/api/3/issue/SAM1-<N>'` returns HTTP 404.

## Gotchas

- Avoid putting double quotes inside role regexes when matching the delete confirmation dialog name (`Delete "SAM1-105 …"?`). Match `/^Delete.*SAM1-<N>/` instead.
- Jira cannot restore deleted issues. Only delete the throwaway issue created by the run.
