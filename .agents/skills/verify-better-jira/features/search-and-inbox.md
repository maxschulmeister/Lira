# Search, command menu, and inbox

A user finds issues and runs actions from `⌘K`, and reads Jira notifications in the Inbox split view.

## Sub-features

- `cmdk-search`: open `⌘K`, find an issue by key or title words, and press `Enter` to open it.
- `cmdk-action`: run issue actions (such as `Change status…`) from `⌘K`.
- `inbox-list`: open `Inbox`, filter unread items, inspect grouped updates, and open a notification in the right pane.

## How to get to it (user POV)

- Press `⌘K` (or click `Search` in the sidebar) from any screen.
- Click `Inbox` in `Main navigation` (or press `g` then `i`).

## Driving it with browse (real Jira)

Preconditions:

- `verify.sh doctor` passes, and the tab is on `/board/1/all`.

- **Command menu search.** Press `Meta+k`. Wait for dialog `Search issues and commands`, fill textbox `Search issues and commands` with `SAM1-8`, wait briefly for results, and press `Enter`. Confirm `Issue title` reads `Develop Transaction History Feature`. Press `Escape` to close the panel.
- **Inbox list.** Click link `/^Inbox/` in `Main navigation`. Confirm URL `/inbox`, heading `Inbox`, and toolbar buttons `Notification actions`, `Show unreads only`, `Add filter`, and `Display options`.
- **Inspect a read notification.** Click an already-read issue row (accessible name starts with `Read <KEY>`) to verify the issue opens beside the list without changing unread counts in Jira.

## Gotchas

- Opening an `Unread` notification in Inbox sends a real read mark to Jira. Pick an already `Read` row when doing non-destructive checks, or restore read state with `u` afterward.
