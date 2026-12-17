# Filters, views, and display options

A user switches board and list layouts, narrows issues with filters or `⌘F`, saves custom views, and switches spaces and status tabs. View preferences persist across reloads.

## Sub-features

- `layout-toggle`: switch between Board and List with `⌘B` or `Display options`.
- `temp-filter`: add a temporary filter, change its operator (`is`, `is not`, `is any of`), and clear it.
- `find-in-view`: narrow visible rows with `⌘F` (`Find in view…`) and restore with `Escape`.
- `saved-view`: create a custom view from `New view` in the sidebar, reload it, and delete it.
- `spaces-and-tabs`: switch spaces in `Your spaces` and toggle `Active`, `Backlog`, and `All issues`.

## How to get to it (user POV)

- Press `⌘B` or open `Display options` in the view bar.
- Click `Add filter`, press `⌘F`, or click `New view` in the left navigation.

## Driving it with browse (real Jira)

Preconditions:

- `verify.sh doctor` passes, and the tab is on `/board/1/all` in board layout.

- **Layout toggle.** Press `Meta+b`. Confirm list group button `Collapse To Do` is visible. Reload and confirm `Collapse To Do` persists. Press `Meta+b` again and confirm board heading `/^To Do /` returns.
- **Temporary filter.** Click `Add filter` › `menuitem` `Status` (exact) › `menuitemcheckbox` `/^To Do/` › `Escape`. Inside group `Temporary filters`, click button `status operator` › `menuitem` `is not` (exact). Reload and confirm `Temporary filters` persists. Click `Clear` (exact) and confirm the filter bar disappears.
- **Find in view.** Press `Meta+f`, fill searchbox `Find in view…` with `SAM1-9`, confirm rows narrow, then press `Escape` to close and restore all rows.
- **Custom view (create and clean up).** In navigation `Main navigation`, click `New view` (exact). Fill textbox `View name` with `Live map view`, add a `Status` filter (`In Progress`), click `Create view`. Confirm breadcrumb heading `Live map view` and URL `/view/live-map-view-...`. Reload and confirm the view persists. Right-click link `Live map view` in `Main navigation`, click `Delete`, confirm in the dialog if shown, and verify the link disappears.
- **Spaces and tabs.** Click `KAN board` in `Main navigation`, confirm breadcrumb link `KAN board`, then switch back to `SAM1 board`. Click `Active` and then `All issues` in `main`.

## Gotchas

- Saved views are stored locally by the server, not in Jira. Always delete test views created during a run.
- Do not add or remove Jira boards in `Your spaces` during a shared verification run: the dev server on `:4800` serves both this workspace and the work workspace.
