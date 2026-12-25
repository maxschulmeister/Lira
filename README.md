# Lira

Lira is a local-first client for Jira Cloud with Linear's speed and keyboard model. A small Bun server on `127.0.0.1` mirrors your boards into SQLite, serves the app, and writes changes back to Jira through a durable local journal. It supports Kanban and Scrum boards, including sprints, story points, epics, and milestones.

Your Jira stays the source of truth. The app, the cache, and the write queue live on your computer, and the server only talks to your own Atlassian site (plus optional GitHub and link previews, described below).

## Why Lira

- **Fast navigation.** Spaces, issues, filters, and search read from a local SQLite mirror instead of waiting on Jira page loads. Active issues arrive first; history fills in behind them.
- **Linear ergonomics.** A command menu, single-key issue actions, issue peek, saved views, a list layout, and `G`/`O` navigation chords.
- **Reliable writing.** Edits paint immediately, then a durable server journal commits them to Jira with retry, restart recovery, and conflict handling. Accepted writes finish even if you close the browser.
- **Local and private.** No Lira account, no cloud proxy. The API token stays on your machine, in the system keychain or a private file, and the server binds only to `127.0.0.1`.

## Install

### Desktop app

The desktop app is a macOS build for Apple silicon. Download `Lira-<version>-arm64.dmg` from the [latest release](https://github.com/sairajchouhan/Lira/releases/latest), open it, and drag Lira into Applications.

**First launch:** Lira is self-signed and has not been notarized by Apple, so macOS will say it cannot verify the app. If you downloaded Lira from the release linked above and choose to open it:

1. Open Lira from Applications. When macOS blocks it, click **Done**.
2. Open **System Settings → Privacy & Security** and scroll down to the Security section.
3. Click **Open Anyway** next to the message about Lira, authenticate, and confirm **Open**.

The option is available for about an hour after the blocked launch; if it isn't there, try opening Lira again. See [Apple's instructions](https://support.apple.com/en-us/102445) for more information.

**Upgrading from v0.5.0 or v0.5.1:** Quit Lira, download the latest DMG, and replace Lira in Applications. The signing identity changed in v0.5.2, so the in-app updater cannot install this update. Your Lira data stays in place.

Later versions update from inside the app. Lira checks on its own, and **Check for updates** in `⌘K` checks right away.

The app runs its local server itself and installs a `lira` command that opens the app. Closing the window keeps Lira running in the Dock, so notifications keep arriving; quitting stops the server. To keep syncing after you quit and start at login, turn on **Keep Lira running in the background** in Settings → General.

### Chrome extension (optional)

Lira Links opens Jira issue links from Slack, email or docs in Lira instead of Jira. Download
`lira-links-extension.zip` from the [latest release](https://github.com/sairajchouhan/Lira/releases/latest) and unzip it
somewhere it can stay. Then open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the
unzipped folder. The first link you click asks to open Lira: tick **Always allow**. See
[its README](./apps/browser-extension/README.md) to open links in a browser tab instead.

### CLI

The installer needs only `sh`, `curl`, `tar`, and `shasum` or `sha256sum`. It supports macOS (`arm64`, `x64`) and Linux (`x64`, `arm64`).

```sh
curl -fsSL https://raw.githubusercontent.com/sairajchouhan/Lira/main/install.sh | sh
lira
```

The installer verifies the release checksum, unpacks the binary under the app home, installs the `lira` launcher in `~/.local/bin`, and registers a background service (launchd on macOS, a systemd user service on Linux). The service starts at login and restarts after a crash. `lira` opens the app in your browser and repairs the service if needed.

```sh
lira             # open Lira
lira uninstall   # remove the service, runtime, and command; asks before deleting data
lira --version
lira --help
```

The installer reads `LIRA_VERSION`, `LIRA_INSTALL_DIR`, `LIRA_HOME`, and `LIRA_RELEASE_BASE_URL` if you need a specific version, location, app home, or mirror.

## Connect Jira

The first launch opens a setup wizard: in the app window on desktop, or at `http://127.0.0.1:4747` from the CLI.

1. Enter your Jira Cloud site (`https://your-team.atlassian.net`), your Atlassian email, and a Jira API token. The form links to Atlassian's token page. Choose where the token is kept: the **System keychain** or a **Private file**.
2. Choose the Jira boards for your sidebar. Search by name, or paste a board link or board ID.
3. Leave **Send edits to Jira** on for two-way sync, or turn it off to browse read-only.
4. Click **Launch Lira**.

You can connect more Jira accounts from the workspace menu at the top of the sidebar, under **Add an account**. Each account gets its own profile, token, and local data.

To replace an expiring token later, open **Settings** (`⌘,`, or `G` then `S`), go to **Jira connection**, and paste a new token. The server verifies it and resumes sync without a restart.

## Feature tour

### Boards and views

- Kanban and Scrum boards, with Active, Backlog, and All issues scopes.
- Sprints, backlog, story points, and sprint progress for Scrum boards.
- Board and list layouts, grouping, ordering, filters, and display options.
- Saved views with their own filters and display settings, plus favorites.
- Epics, shown as projects, and fix versions, shown as milestones.
- Issues with sub-issues, relations, links, attachments, and Jira history.

### Issue view and editor

- A rich editor for Jira's document format: headings, lists, checklists, tables, code blocks with highlighting, panels, expands, mentions, emoji, smart links, and inline media.
- Comments with threads, replies, reactions, editing, deletion, and undo.
- Property menus for status, assignee, priority, labels, issue type, due date, epic, milestone, sprint, and estimate.
- Watchers, subscribers, issue links, web links, and file or image attachments.
- GitHub pull requests linked from Jira, or found through a local `gh` login or `GITHUB_TOKEN` (read-only).

### Finding and moving around

- `⌘K` command menu for boards, views, issues, actions, and settings.
- Instant search over the local mirror, plus find-in-view.
- Recents, favorites, and a keyboard shortcuts panel (`⌘/`).
- Light and dark themes that follow your system.

### Inbox and notifications

- A split-pane inbox for Jira mentions, comments, status changes, reactions, and Confluence page activity, including section diffs and inline Q&A threads.
- Read/unread sync back to Atlassian, snooze, delete, bulk cleanup, and undo.
- Desktop notifications for new inbox items.

### Local-first sync

- The board mirror updates over Server-Sent Events, so open tabs stay current without polling every screen.
- Edits are optimistic; the server accepts them into a durable journal before acknowledging. Creates and comments carry deduplication keys so a retry cannot duplicate them.
- Unsent drafts and files stay in the browser while the server is unreachable, and are submitted when it is back. Drafts survive reloads.
- Undo history is per client. Accepted writes can be reversed with another write, not by pretending they never happened.

### Jira terms in Lira

| Lira | Jira object | Linear analogue |
| :--- | :--- | :--- |
| Space | A board in **Your boards** | Team |
| Epic | Epic | Project |
| Milestone | Fix version | Milestone |
| Sprint | Sprint | Cycle |
| Issue | Issue | Issue |

## Keyboard basics

| Keys | Action |
| :--- | :--- |
| `⌘K` / `Ctrl+K` | Open the command menu |
| `⌘/` / `Ctrl+/` | Show keyboard shortcuts |
| `⌘,` / `Ctrl+,` | Open settings (desktop app) |
| `/` | Search |
| `C` | New issue |
| `V` | New issue in full screen |
| `Space` | Peek at the focused or hovered issue |
| `Enter` | Open the focused issue |
| `↑` `↓` or `K` `J` | Move through issues |
| `←` `→` | Move across board columns |
| `⌘B` / `Ctrl+B` | Switch between board and list layouts |
| `S` `A` `P` `L` | Change status, assignee, priority, labels |
| `F` | Add a filter |
| `⌘F` / `Ctrl+F` | Find in the current view |
| `⇧V` | Show display options |
| `G` then `I` | Go to the inbox |
| `⌘A` / `Ctrl+A` | Select every notification in the inbox list |
| `X` or `⇧⌘`-click | Select separate notifications |
| `⇧`-click or `⇧↑` `⇧↓` | Select a range of notifications |
| `G` then `M` | Go to my issues |
| `G` then `P` | Go to epics |
| `G` then `B` | Go to the backlog |
| `G` then `A` | Go to active issues |
| `G` then `E` | Go to all issues |
| `G` then `C` | Go to sprints (Scrum boards) |
| `O` then `B` | Open a board |
| `O` then `I` | Open an issue |
| `O` then `V` | Open a view |
| `⌘Z` / `Ctrl+Z` | Undo |
| `⌘⇧Z` / `Ctrl+Shift+Z` | Redo |
| `Escape` | Close the top layer, peek, or clear the selection |

The full list is in the app under `⌘/`.

## Out of scope

Lira handles Kanban and Scrum boards, but it is not trying to reproduce all of Jira. These stay out:

- Components and time logging.
- Bulk actions on issues, shared views, triage, templates, and recurring issues.
- Real-time collaboration.
- Anything Jira cannot store or run.

## Privacy and local data

Lira is not a hosted service. There is no Lira account and no proxy between you and Jira.

| Location | Contents |
| :--- | :--- |
| `~/Library/Application Support/Lira/` (macOS) or `$XDG_DATA_HOME/lira` (Linux) | Durable app root: `settings.json`, `user.db`, saved views, preferences, and profiles |
| System keychain (service `Lira`) or `<profile>/secrets/jira-credential.json` | Your Atlassian email and API token, in the store you chose during setup (switch it in Preferences → Jira connection). The file is folder `0700`, file `0600`. Never written to SQLite, API responses, exports, or browser storage |
| `<profile>/user.db` | Saved views, preferences, accepted writes, upload bytes, and receipts |
| `~/Library/Caches/Lira/` (macOS) or `$XDG_CACHE_HOME/lira` (Linux) | Rebuildable `cache.db` mirror and `trips.jsonl` diagnostics |
| `LIRA_HOME` | Overrides both roots for a dev copy, test run, or alternate profile |

The server binds to `127.0.0.1` and does not listen on LAN or public interfaces. Network requests go to your Atlassian site, to GitHub when pull request data is configured or available through `gh`, and to URLs you ask it to preview. Nothing is sent to Lira.

Releases publish SHA-256 checksums. `install.sh` and the in-app updater verify them before installing. See [SECURITY.md](./SECURITY.md) for the threat model and vulnerability reporting.

## Development

Requirements:

- [Bun](https://bun.sh) 1.4.4, the version pinned in `package.json`.
- Java 21+ and `tla2tools.jar` 1.7.4 for the formal models. Set `TLA2TOOLS_JAR` if it is not in a default location.

Clone and install:

```sh
git clone https://github.com/sairajchouhan/Lira.git
cd Lira
bun install
```

### Run without a Jira account

`bun run dev:desktop` runs the desktop app and its real server against a synthetic Jira site, on a disposable home.

### Run against your own Jira

```sh
bun run setup ~/lira-sandbox
bun run dev ~/lira-sandbox
```

`setup` asks for your site, email, token, boards, and whether edits should go to Jira. `dev` restarts the backend when source changes. The folder holds that profile's settings and cache, outside the repo. Use a personal sandbox site, not a production Jira you do not want to write to.

To run the production server from source instead, use `bun run start ~/lira-sandbox`.

### Build the desktop app

```sh
bun run dev:desktop   # disposable home, fake Jira, hot reload
bun run dist:desktop  # the app and a DMG under apps/desktop/release/
```

You can also build the standalone binary:

```sh
bun run build:binary
./dist/bin/lira
```

### Checks

```sh
bun run check:all   # typecheck, lint, unit tests, the TLA+ models with their bug replays, and the user journeys
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for every check and the pre-PR workflow, and [ARCHITECTURE.md](./ARCHITECTURE.md) for startup, the desktop app, storage, write recovery, and the keyboard focus contract.

## Release

Releases are built by [`.github/workflows/release.yml`](./.github/workflows/release.yml) from a `v*` tag.

Set `"version"` in `package.json`, then:

```sh
git commit -am "Release Lira 0.5.6"
git tag v0.5.6
git push origin main v0.5.6
```

The tag must match `package.json`. The workflow builds:

- CLI archives for macOS `arm64` and `x64`, and Linux `x64` and `arm64`.
- A macOS `arm64` DMG and ZIP with the signed CLI sidecar inside the app.
- `SHA256SUMS` and the updater manifests for the release.

Nothing publishes unless the packaged app launches on an upgraded home and on a first install (`smoke:desktop`), and the
journeys that write to Jira pass on the sandbox site (`E2E_JIRA=sandbox bun run test:e2e`, with the `SANDBOX_JIRA_EMAIL`
and `SANDBOX_JIRA_TOKEN` secrets). To run all of that on a commit without releasing, start the workflow by hand with
`dry_run` on.

## License

[MIT](./LICENSE)
