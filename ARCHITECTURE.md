# How Lira runs

Lira runs with one local Bun server per app root. The desktop app or the CLI starts or discovers that server, which owns profiles, SQLite data and Jira sync. The UI runs in the desktop app's window or in your browser.

```mermaid
flowchart LR
  Desktop[Desktop app] --> Server[Bun server]
  CLI[CLI launcher] --> Server
  Browser[Browser] --> Server
  Server --> Profiles[Profile runtimes]
  Profiles --> Durable[user.db: views, preferences, write journal, receipts]
  Profiles --> Cache[cache.db: Jira mirror and derived caches]
  Profiles <--> Jira[Jira / Atlassian]
```

## Opening a board

Source development and the installed CLI use the same `startOrDiscover` function. A SQLite startup transaction serializes discovery and binding, so concurrent launches attach to one owner instead of starting another journal executor. The preferred address is `http://127.0.0.1:4747`; the launcher remembers its selected port if that port is occupied. Use the printed address rather than inventing another profile server. The default profile uses `/`; another profile uses `/p/<id>`. Its APIs use `/api/p/<id>/…`.

Each profile owns its Jira client, mirror and write journal. The server reads boards from SQLite and pushes mirror changes over SSE. Property polling remains the reconnect fallback. A slow read cannot overwrite a newer write answer. Jira and Confluence notifications use their per-profile feed. The browser delivers OS notifications through a Service Worker. Inbox read/unread marks retain their separate, verified Atlassian feed protocol.

## The desktop app

The Electron shell starts the server as its own child process (`desktop-sidecar.ts`) and hands it the app root over a bootstrap pipe. The sidecar runs the same `startOrDiscover`, so when a server already owns that app root it attaches to it instead of starting a second one; there is never an "another server is using this data directory" error. When the shell quits, the pipe closes and the sidecar it started exits.

The background service is opt-in: **Keep Lira running in the background** in Settings → General. Turning it on asks first, installs a login service (launchd on macOS) and moves the server into it, so sync continues after you quit and resumes at login. Turning it off removes the service and the app's own server takes over again. Upgrading from 0.5.x removes the service those versions installed by default. The standalone CLI (`install.sh`) still installs its service, because it has no app to run the server.

The app also installs `~/.local/bin/lira`, a launcher that opens the app rather than starting another server.

## Changing an issue

1. The browser changes the display immediately and records its own undo step. Its small in-memory submission list merges bursts and holds comment deletion during the undo window.
2. The server validates the request and commits its operations to `user.db`. Upload requests commit the bytes and their digest there too. Only then does it acknowledge the request.
3. The server runs the request through the Jira writer. Its durable ledger records create/upload intent before contacting Jira. An uncertain answer is reconciled before retrying. Other issues can progress while one issue waits.
4. The browser follows a receipt to obtain Jira's result. Creates and comments receive their Jira IDs. The journal keeps those aliases for later dependent requests. The client settles its optimistic state without overwriting a newer local edit.

Development uses Bun `--watch` to restart the backend process on source changes, so old in-memory poll loops do not survive a reload.

The durability boundary is server acceptance, not an optimistic paint. If the local server is unavailable, no new write is accepted. Retained text/files remain drafts; they do not become an independently owned offline Jira queue. The unload warning covers unsubmitted drafts and held deletes. An accepted job continues after every browser closes.

There is one execution path. An HTTP caller that does not request an asynchronous receipt waits on the same journal. This also lets a browser already open during an upgrade finish its work without understanding the new receipt response.

## Quitting, restarting and recovery

A server restart reopens pending journal rows and their upload bytes. It uses the durable Jira ledger to distinguish an unsent create from one whose answer was lost. Retry and deduplication no longer depend on a browser tab claiming another tab's work.

A returning browser reopens its server receipts. Older saved browser edits and any unsubmitted drafts are read without deletion and compared with Jira before submission. Existing create/comment identities remain intact. New browser data uses the same account/profile namespaces as before. Opening another browser does not transfer IndexedDB drafts or undo history; accepted server work is shared.

Undo remains per client. A held comment delete can be cancelled locally. Once a request is accepted, restoring a draft cannot unsend it; wait for its result and use Undo to reverse the change. A definitive Jira refusal returns comment text to its composer and retains a conflicting description beside Jira's version.

## What is stored where

| Data | Owner and lifetime |
| --- | --- |
| Credentials | Per profile, in the store setup chose (`credentialStore` in `settings.json`): the OS keychain through `Bun.secrets` (service `Lira`, item named by the profile folder), or a private record under `secrets/` (`0700`/`0600`) written atomically by the owning server. No choice means the record. Switching writes the new store, reads it back, records the choice, then removes the old copy. Setup defaults to the keychain only where it stays silent (running from source under Bun); a release signed without an Apple Team ID defaults to the record, because macOS would ask for the login password after every update. |
| Settings and profile selection | The existing app root. One server discovers all profiles. |
| Saved views and shared preferences | Profile `user.db`, durable. |
| Accepted writes, upload bytes and create receipts | Profile `user.db`, scoped to Jira site/account. Bytes are released only after completion. Receipts are not expired automatically. Completed records grow with usage; future compaction must retain deduplication identities. |
| Board mirror and derived reads | Profile `cache.db`, rebuildable after the first upgraded startup imports old receipts. |
| Drafts, local-only documents, undo, retained files | Existing browser storage and account/profile namespace. Preserved. |
| Browser receipt references | Request IDs only. Operations and accepted upload bytes live on the server. |

On macOS, the durable root is `~/Library/Application Support/Lira` and the cache root is `~/Library/Caches/Lira`. Named profiles live below their existing `profiles/<id>` directories. Linux uses the existing XDG roots. `LIRA_HOME` remains the single home override.

Old cache receipts are copied in a transaction before writes start. Existing durable rows win, and the original cache remains intact. Do not clear an old cache before the first upgraded startup imports it.

## Finding a write problem

All requests below use the selected profile's API prefix.

- `GET /api/writes` lists pending requests, their operations and retry counts.
- `GET /api/writes/<id>` returns `202` while pending, then Jira's result or refusal.
- `GET /api/writes/<id>/request` returns that request's immutable input.
- A receipt-aware submit sends `X-Lira-Write-Id`. Reusing an ID for different operations returns `409`.

The server refuses cross-origin access to these APIs. Durable account scopes prevent another account using the same request ID from claiming the work. A disabled-write profile retains jobs without executing them.

## Save & edit lifecycle contract

Server acceptance (`202 Accepted` after durable commit into `write_jobs` in profile `user.db`) is the durability boundary. An optimistic browser paint is never durable on its own.

### Lifecycle stages and promises

| Stage | Where it lives | Who owns retries | Safe to close app? | UI promise (`app-chrome.tsx`) |
| --- | --- | --- | --- | --- |
| **Unsent draft / held delete** | Browser `local-edits.ts` + IndexedDB + `outbox.ts` (`!job.accepted` or `heldDeletes`) | Browser outbox (`reach()` every 5s or on `online` event) | **No** (`beforeunload` warns while `outbox.unsent()` is true) | `Sending N to Jira…` (or `Still sending N to Jira: Can't reach the Lira server…` when offline) |
| **Server-accepted (pending)** | Server `write_jobs` (`result IS NULL`) + browser `write-receipts.ts` (ID only) | Server `write-journal.ts` (`drain()`, exponential backoff `5s..60s`) | **Yes** (server completes or resumes on restart; browser reattaches by receipt ID) | `Sending N to Jira…` while first attempt runs; `Still sending N to Jira: <error>` once server retries or loses server contact |
| **Uncertain (lost Jira answer / 5xx / 429 / crash mid-write)** | Server `write_jobs` (`attempts > 0`, `result IS NULL`) + `write_ledger` intent | Server `write-journal.ts` + `jira-writes.ts` reconciliation | **Yes** | `Still sending N to Jira: <error>` with `Retry now` action |
| **Jira-confirmed** | Server `write_jobs` (`result` committed, `bytes = NULL`) + `write_aliases` + mirror | None (terminal) | **Yes** | `Saved to Jira` (only when `pendingWrites === 0`, `pendingInbox === 0`, and `!writeError`) |
| **Refused (Jira 4xx / permission / validation)** | Terminal error in `write_jobs.result`; client rolls back via Jira's returned copy (or keeps draft for create/comment/description) | None (user action required) | **Yes** | `Not saved to Jira: <key>: <reason>` + error toast explaining what was kept or reverted |
| **Conflicted (stale description base)** | Terminal `DESCRIPTION_CONFLICT` in `write_jobs.result`; editor keeps both versions | None (user picks version in editor) | **Yes** | `Not saved to Jira` + conflict banner in description editor |

### Write types, idempotency, and dependencies

Every `Op` in `packages/shared/src/jira-ops.ts` (plus binary uploads via `/api/issues/:key/attachments`) follows one of three retry-safety rules:

- **Idempotent overwrites / set-state:** `fields`, `status`, `rank`, `watcher`, `link`, `weblink`, `attachment.delete`, `comment.edit`, `comment.delete`, `delete`. Safe to replay on `resend: true` (Jira converges to the desired value; `fields.description` checks `descriptionBase` against Jira's current text to prevent silent clobbering; `comment.delete` waits out the 8s browser undo window while counting as pending so the UI never claims `Saved to Jira` early).
- **At-most-once creates with durable dedupe keys:** `create` (`client` property tag `lira`), `comment` (`client` property tag `lira`), and `upload` (`client` digest + filename/size/author ledger match). `write-journal.ts` stamps a deterministic `client` ID (`request:<writeId>:<index>`) at acceptance if omitted, and persists `attempts = attempts + 1` **before** contacting Jira so a `SIGKILL` mid-request always enters the reconciliation path on restart.
- **Ordering and dependency chains:**
  - Writes to different issues run independently in `write-journal.ts`; a blocked or backing-off issue never stalls unrelated issues.
  - Writes to the same issue stay strictly ordered by `seq`.
  - A `create` (`PREFIX-NEWn`) runs before any edit, comment, upload, or cross-issue link referencing `PREFIX-NEWn`. When it succeeds, `write_aliases("issue", ...)` rewrites all queued dependents to Jira's real key. When it is refused, `write_aliases("refused", ...)` fails all dependents deterministically.
  - A `comment` (`local-*`) runs before any `comment.edit`, `comment.delete`, or reply (`parentId`) referencing that `local-*` ID. When it succeeds, `write_aliases("comment", ...)` rewrites dependents; when refused, `write_aliases("refused-comment", ...)` fails dependents cleanly without sending a local ID to Jira.
  - Stale responses and rereads: `local-edits.ts` tracks `answeredWrites` and pinned local fields so an older Jira read or `reread()` never overwrites a newer local edit; `outbox.ts` keys `answers` by `currentKey(key)` across rekeys.
  - Undo: `undo-history.ts` rewrites local issue/comment IDs on rekey and sends inverse ops through the same outbox + durable journal pipeline (or cancels an unsent `heldDeletes` timer before it ever leaves the browser).

### Adding a new write type to the contract and harness

1. Add the variant to `Op` in `packages/shared/src/jira-ops.ts` (with `opsFor`, `mergeOps`, `renameIds`/`renameCommentIds`, and `namesKey` support).
2. Implement execution and replay-safety in `apps/server/src/jira-writes.ts` (and assign a `client` dedupe key in `write-journal.ts` if non-idempotent).
3. Add it to the exhaustive `ALL_OP_KINDS` inventory in `apps/server/src/write-lifecycle-harness.ts` (TypeScript fails to compile if any `Op["op"]` is omitted).
4. Run `bun test apps/server/src/write-recovery.test.ts`, `bun run test:explore`, and `bun run verify:models --prove-bugs`.

## Rich-text document integrity contract

Every Jira description and comment passes through `normalizeDocument` (`packages/shared/src/document.ts`) → `toEditorDocument` (`apps/web/src/features/editor/rich-document.ts`) → ProseMirror transactions → `fromEditorDocument` → `descriptionSession` (`apps/web/src/features/issue/description-session.ts`) → `opsFor` (`packages/shared/src/jira-ops.ts`) → `jira-writes.ts`.

### Node, mark, and attribute preservation matrix

| ADF category | Nodes / marks | Preservation status | Notes |
| --- | --- | --- | --- |
| **Editable blocks** | `doc`, `paragraph`, `heading`, `bulletList`, `orderedList`, `listItem`, `taskList`, `taskItem`, `codeBlock`, `blockquote`, `panel`, `expand`, `rule`, `table`, `tableRow`, `tableCell`, `tableHeader` | **Editable + extra attrs preserved** | Each node carries `original` (`data` + `hadContent`). Untouched extra attributes (e.g. `table.attrs.layout`, `tableCell.attrs.background`, `colspan`, `rowspan`, `colwidth`, `localId`) survive round-trip. |
| **Editable inline marks** | `strong`, `em`, `underline`, `strike`, `code`, `link`, `subsup`, `textColor`, `backgroundColor` | **Editable + extra attrs & order preserved** | Mark order is retained via `textMetadata.order`. Extra mark attributes survive via `mark.attrs.original`. `code` excludes formatting marks other than `link` and opaque marks (Jira's schema rule). |
| **Preserved read-only atoms** | `mention`, `emoji`, `status`, `date`, `inlineCard`, `blockCard`, `embedCard`, `mediaSingle`, `mediaGroup`, `media`, `mediaInline` | **Preserved read-only** | Stored with their full original ADF payload (`original` or `raw`) and emitted unchanged on save. |
| **Unknown / invalid ADF** | Any unfamiliar node type (e.g. `decisionList`, `nestedExpand`, custom app nodes), any unfamiliar mark (e.g. `annotation`, `alignment`, `indentation`, `border`), extra attributes on known nodes/marks, or invalid nesting | **Preserved opaquely** | Unknown blocks → `opaqueBlock`, unknown inline nodes → `opaqueInline`, unknown marks → `opaqueMark` (on both text and blocks via `BLOCK_MARKS`). Editing around them leaves their exact ADF JSON untouched. |

### Intentional normalization vs. damage

- **Intentional normalization:** key ordering (`sameDocument` canonicalizes object keys), stripping editor-only `mediaBoundary` helper paragraphs, stripping empty `{ type: "text", text: "" }` nodes, omitting `codeBlock.attrs.language: null`, minting missing `localId` on newly created `taskList`/`taskItem`, and swapping temporary local media IDs (`collection: "local"`) to Jira attachment IDs after upload.
- **Damage (forbidden):** dropping or altering unknown nodes/marks/attributes, reordering table cells, stripping `colspan`/`rowspan`/`colwidth`/`background`, mutating untouched regions when editing one sentence, or discarding formatting-only/media-only drafts or remote conflicts.

### Unchanged semantics, conflict detection, and late media

- **Unchanged:** `sameDocument(a, b)` compares canonicalized ADF JSON. Opening and saving without edits sends nothing.
- **Conflict detection (client & server):** Both `descriptionSession` (`observe`/`recover`) and `jira-writes.ts` (`descriptionBaseDigest` via `documentDigest`) detect **text, formatting-only, link-only, checkbox-only, table-only, and media-only** remote changes while ignoring mere local→Jira media-ID swaps. On conflict, saves pause and both versions stay recoverable in the editor/history.
- **Late media:** Media uploads finishing after the editor closes merge into the latest issue description via `descriptionSession.lateMedia()`, unless `discardLateMedia(scope)` marked the draft discarded.

### Adding a new ADF node or mark to the contract and corpus

1. Add its schema spec and conversion in `apps/web/src/features/editor/rich-document.ts` (preserving `original` for extra attributes).
2. Add a representative fixture to the synthetic ADF corpus in `apps/web/src/features/editor/rich-document.test.ts` with independent preservation expectations.
3. Run `bun test apps/web/src/features/editor/rich-document.test.ts` and `bun run test:explore` (`DOC_EXPLORE_SEED`, `DOC_EXPLORE_STEPS`).

## Proving changes

Run `bun test`, `bun run typecheck`, `bun run lint`, and `bun run verify:models --prove-bugs`. Browser journeys run with `bun --bun node_modules/@playwright/test/cli.js test`; use `--project=webkit` for the Desktop renderer subset. The explicit Bun invocation also works on machines whose default Node is too old for Playwright.

`write-recovery.test.ts` kills actual Bun child processes with `SIGKILL` before execution and after synthetic Jira has applied a field change, create, comment or upload. It checks that reopening and resending produces one mutation. `server-writes.e2e.ts` drives browser close/reload, concurrent submission and uploads through the production journal with synthetic Jira behavior. Other fixture tests retain explicit transport-failure simulations. None uses work Jira.

The formal journal model checks commit-before-ACK, retained upload bytes and lost-answer deduplication. Deliberately broken variants must fail. It models process crashes, not hardware power loss or every behavior of Jira's remote API.

Desktop builds without a configured signing identity use an explicit ad-hoc macOS signature and verify the resulting bundle. This supports local use; it does not provide notarization for teammate distribution.

## Keyboard & focus interaction contract

Lira follows a **single-owner focus and selection architecture** verified against live Linear (`linear.app`):

- **Durable open route (`store.selected` + `store.panel`):** Owns only the open issue in the URL/history (`/issue/KEY`, `?issue=KEY`). Browsing focus never mutates `store.selected` or calls `navigate()`.
- **Ephemeral browsing focus (`apps/web/src/lib/focus-store.ts`):** Pure reactive store owning the single `active` item across Board, List, Saved Views, Epics, Inbox, and Sub-issues, plus zero-rerender pointer `hovered` state, input `modality`, non-modal `peek`, `panelReturn` memory, foreground modal `layers`, and pure `resolveIssueKey()` / `resolveEscapeAction()` resolvers.
- **Single DOM bridge (`apps/web/src/components/focus-dom.ts`):** Ref-based `registerFocusable` element registry, deterministic `flushPendingFocus`, `useFocusSurface`, `useFocusLayer`, and one root `installFocusObserver()` mounted in `App.tsx` (`Shell`). Enforced structurally by the `better-jira/no-focus-sync-patch` lint rule (forbidding ad-hoc `focusin`/`pointerdown` sync patches in route views).

| Context | Keyboard owner | Focus / selection / hover rules | Escape & transition behavior |
| --- | --- | --- | --- |
| **Board / List / Saved Views** (`!panel`, `!overlay`) | `focus-store.ts` + `focus-dom.ts` + `shortcuts.tsx` | Single chain: `focusStore.active` (`data-selected`) and DOM focus (`[role="row"][data-key]`) stay 1:1 on `j`/`k`/arrows, `Tab`, `Mod+B`, and cross-column moves via `registerFocusable`. Tabbing onto a non-row control (`…`, `+`, toolbar, sidebar) or clicking empty space clears `active` so two elements never show competing focus rings. Pointer hover (`movedPointer`) targets shortcuts only when `modality === "pointer"`. | First `Escape` closes Peek if open, next `Escape` clears `active` and blurs the row; `useFocusSurface` prunes stale items immediately when filtered out or deleted. |
| **Issue Peek** (`Space`) | `focus-store.ts` (`peek` slice, non-modal) | DOM focus stays on the board/list card; `peek` follows `active` and intentional pointer hover automatically. | `Escape` (or `Space`, or hold > 250ms release) closes Peek first while keeping card selection and focus intact. |
| **Full Issue / Side Panel** (`panel`) | `issue-view.tsx` + `shortcuts.tsx` | `resolveIssueKey()` always resolves to `store.selected` (or an active/hovered sub-issue inside the panel), never a background board card. `Mod+[` / `Mod+]` step history back/forward. | `Escape` exits an active editor first; the next `Escape` closes the panel (`selected: null`) and `syncFocusFromRoute` restores DOM focus to `panelReturn`. |
| **Epics** (`G` then `E`) | `focus-store.ts` (`surface: "epics"`) | `j`/`k` steps `getSurfaceOrder("epics")` and focuses `EpicLink`; Tab off, empty click, `Escape`, or filtering out clears `active`. | `Escape` from an opened epic returns focus to that epic's link. |
| **Inbox** (`G` then `I`) | `inbox.tsx` + `focus-store.ts` (`surface: "inbox"`, `clearOnOutsideFocus: false`) | `j`/`k` steps notifications, scrolls registered row, and opens the right pane; board card hover never interferes. | `Escape` closes the notification pane back to the inbox root with nothing selected. |
| **Command Palette / Search / Pickers / Menus / Nested Dialogs** | Foreground `useFocusLayer` (`Dialog` / `MenuSurface` / `Popover` / `ActionMenu`) | Topmost `FocusLayer` owns all keys; `hasOpenLayer()` pauses background shortcuts; nested menu-to-dialog handoff preserves the original opener. | `Escape` closes only the topmost layer; `popFocusLayer` restores logical `returnTarget` (surviving cross-column remounts) or `returnElement` without polling. |
| **Editors** (title, description, comments) | ProseMirror / `rich-editor.tsx` | Typing, selection, IME composition, and `Mod+Enter` submit stay inside the editor; single-key app shortcuts are ignored (`ignoreInputs`). | `Escape` dismisses any open caret menu first, else blurs the editor back to the issue. |

### Adding new routes, overlays, or shortcuts

1. **Shortcuts:** Register in `apps/web/src/features/navigation/shortcuts.tsx` with accurate `when` guards and `ignoreInputs` semantics; never bind ad-hoc global `keydown` listeners that bypass `overlay` / `toolbar` / `actionMenuOpen()`.
2. **Overlays / Dialogs / Menus:** Use `Dialog` (`apps/web/src/components/dialog.tsx`) or `ActionMenu` (`apps/web/src/components/action-menu.tsx`) so `useReturnFocus` and foreground focus trapping apply automatically.
3. **Verification:** Run `bun run test:keyboard` (Chromium + WebKit via `playwright.config.ts`, also enforced in CI) and `bun run test:explore` for broader seeded state-machine runs (`KEYBOARD_EXPLORE_SEED`, `KEYBOARD_EXPLORE_STEPS`).
