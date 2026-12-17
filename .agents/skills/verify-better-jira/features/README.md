# better-jira verification map

This directory is the maintained source for verifying what a better-jira user can do. Read this index, then use the matching feature file as the recipe.

## Baseline preconditions

- `verify.sh doctor` passes: `:4800` is on the sandbox Jira (never the work site), writable, and holds issues.
- The `verify-better-jira` tab is open in your personal browser profile on `http://127.0.0.1:4800/`.
- The sandbox Jira holds board 1 (`SAM1 board`) with SAM1-1 … SAM1-10, and `KAN board` with KAN-1, KAN-2, KAN-3, KAN-15, KAN-16. SAM1-6, SAM1-8 and SAM1-9 are plain To Do tasks, safe to edit and put back (SAM1-6 and SAM1-8 have priorities; SAM1-9 has none, so avoid setting a priority on SAM1-9).

## Driving conventions

- Prefer roles and accessible names (`Issue title`, `Jira save status`, column `grid` + card `row` named `<KEY> <title>`) over CSS or position.
- A change counts as saved when `Jira save status` reads `Saved to Jira` and `verify.sh jira` shows the new value.
- Put back every value you changed, through the UI, and confirm it with `verify.sh jira`.

## Proof and skip reporting

- Save to `$(verify.sh evidence <run-id>)`: Jira JSON before and after, screenshots before and after, the status text, and the feature ID and entry point used.
- A write that must land once is proven by the issue's changelog, not by the current value alone.
- Report an unreachable entry point with what you tried and the missing precondition.

## Features

- [Offline edits](./offline-edits.md): edits made offline wait, then reach Jira once on reconnect. Proven end to end.
- [Issue edits](./issue-edits.md): title and properties from the issue view and from board cards.
- [Board moves](./board-moves.md): dragging a card to another column transitions it in Jira.
- [Comments](./comments.md): add, edit, reply to and delete comments.
- [Create and delete issues](./create-and-delete-issue.md): create issues from the composer, verify in Jira, cancel and confirm delete.
- [Description editor](./description-editor.md): edit descriptions with autosave to Jira ADF and reload persistence.
- [Web links](./web-links.md): add and remove remote links in the Resources section.
- [Relations and watchers](./relations-and-watchers.md): link and unlink issues, and subscribe or unsubscribe watchers.
- [Filters, views, and display options](./filters-views-and-display.md): board/list layout, temporary filters, find in view, saved views, spaces, and tabs.
- [Search, command menu, and inbox](./search-and-inbox.md): `⌘K` issue search and commands, plus the Inbox split view.
