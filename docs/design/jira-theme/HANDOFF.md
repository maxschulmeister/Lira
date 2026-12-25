# Handoff: Lira Jira theme

You are restyling the Lira web app (`apps/web`) to match an approved Figma design: less Linear, more Jira, with better contrast and a list view that stays usable with many issues. This is a visual change, a new logo and two new list behaviours (section 6). Data, sync, routes and shortcuts stay as they are.

Files next to this one:

- `tokens.css`: every color value, light and dark, under the variable names the code already uses. Reference only, do not import.
- `lira-icon.svg`: the new logo, cropped to its tile. For the app itself and the favicon.
- `lira-app-icon.svg`: the same logo at 1024px with the margins a macOS icon needs. For the desktop icon.
- `screens/`: PNGs of the approved screens, if the user has added them.

## 0. First commit: update the agent rules

`AGENTS.md` tells every agent to copy Linear and to check live Linear before any UI edit. That contradicts this design. **The user has approved this change, so make it first and don't ask again.** From then on this folder is the visual reference, and Linear stays the reference for behaviour.

`CLAUDE.md` has the same content. If it is a symlink, edit only `AGENTS.md`. If it is a copy, change both the same way.

**1. Opening paragraph** under "What we are building". Replace "We are building a fast, Linear-inspired local UI … asks for something different." with:

> We are building a fast local UI on a Jira Cloud backend: Linear's speed and keyboard ergonomics, with our own Jira-style look. The look is defined in `docs/design/jira-theme/HANDOFF.md`, not by Linear.

**2. Last bullet of the same section.** Replace "drawn cleanly in Linear's style" with "drawn cleanly in the app's own style".

**3. "Reference UI & Verification (Mandatory)".** Replace the sentence "This app is a Linear clone on Jira Cloud. Never guess …" and item 1 with the text below. Items 2 and 3 stay.

> This app behaves like Linear but does not look like it. Two references, never mixed:
>
> - **Look** (color, spacing, borders, radius, icons, what a card or row shows): `docs/design/jira-theme/HANDOFF.md` and the Figma file it links. Never restyle something to match Linear.
> - **Behaviour** (keyboard, focus chain, Escape rules, transitions): Linear. Never guess it from code alone.
>
> 1. **Check live Linear before keyboard, focus or interaction edits** (not for visual edits): Use Browse MCP against the user's personal Linear workspace (`raj-chrome`, `https://linear.app/sairajchouhan`) to observe exact interactive behavior, focus chain, Escape rules, and transitions. If that workspace isn't available on this machine, keep the existing behaviour and say so.

**4. "Rule enforcement table".** In the last row, replace "Check live Linear (`raj-chrome`) before UI/keyboard/focus edits" with "Follow `docs/design/jira-theme/HANDOFF.md` for visuals, check live Linear before keyboard/focus edits".

**5. Other places.** Search `.agents/` and `.claude/` for rules that say to match Linear's look, and scope them to behaviour the same way.

After that, work by this split:

| Follow this handoff | Keep as it is today (Linear's model) |
| --- | --- |
| Color, borders, radius, shadows, spacing, icons, logo, what a card or row shows | Keyboard shortcuts, focus chain, Escape rules, drag and drop, hover intent, optimistic writes, virtualization |

Many comments in the code explain a value by pointing at Linear's bundle. Where you change the value, replace the comment. Don't leave one that contradicts the code.

`AGENTS.md` also names tools that may not exist on this machine (`:4800`, Rex, `delegate_task`). If they don't, run `bun run dev:desktop`: the real server against a fake Jira on a disposable home. Never touch the installed app on `127.0.0.1:4747`.

## 1. Source of truth

Figma file: `https://www.figma.com/design/WC95zYttXyPZaLwpQwmKve/Lira`, page "Lira screens". Frames whose name ends in "Original" show the old look, for comparison only.

| Screen | Dark | Light |
| --- | --- | --- |
| Setup, step 2 | `2:3136` | `9:5549` |
| Board | `2:997` | `2:3724` |
| List | `9:4655` | `9:5617` |
| List, many issues | `10:22181` | `10:23149` |
| Issue panel | `2:1683` | `9:6200` |
| Inbox | `2:2633` | `9:6977` |
| Command menu | `2:2974` | `9:7295` |

Open one with `?node-id=2-997` (a dash instead of the colon). Components are on the page "Lira components" (`2:389`).

If sources disagree: Figma, then this file, then the current code.

## 2. Rules behind the design

1. **Same palette step in both themes.** Sidebar = neutral 1, content = neutral 2, card = neutral 3. One exception: light cards are white.
2. **One selection style.** Selected, active or highlighted always means `--selected`: a see-through brand blue on a 6px radius. No left bars, no underlined tabs, no colored outlines. It applies to sidebar rows, view tabs, inbox rows, list rows, menu rows, Setup boards and the selected card.
3. **Hover** is the lighter `--hover-tint`.
4. **No nested cards.** The code block and the comment composer are the only boxes inside content.
5. **Few lines.** Vertical lines split board columns. Faint horizontal lines split list rows. Nothing else gets a line unless this file says so.
6. **Contrast.** Text 4.5:1 or more; status icons, label dots, input borders and empty checkboxes 3:1 or more. The Figma screens pass. Keep it that way.
7. **Never color alone.** Status, type and priority always have their own shape too.

The keyboard focus ring (1px `--accent`) is not a selection style. **Keep it.** It isn't drawn in Figma.

## 3. Colors and base components

Start with `tokens.css`. These need care:

- **See-through fills over scrolling content.** The list's group header is sticky and rows scroll under it. Its tint has alpha, so it must sit on an opaque `--panel` layer, or the rows show through. The same goes for anything sticky, floating or dragged.
- **Selected card:** `background: linear-gradient(var(--selected), var(--selected)), var(--card)`.
- **`--sel` is now a neutral gray** (initials, pressed buttons). Search for `bg-sel` and `data-selected:bg-sel`: wherever it means "selected", use `--selected`.
- **`[data-elevation]` blocks** in `control-tokens.css` redefine `--panel`, `--fg*`, `--btn`, `--menu-sel` and more for popups. Update them too, or menus keep the old colors. Popup surface: light `#ffffff`, dark `#1c1c1e`. Highlight: `--selected`.
- **Code highlighting:** the only syntax color that changed is dark blue, `#2482d8` to `#4c9fe6`.

**Radius:** 3px type icons; 4px chips, lozenges, checkboxes, keycaps and 16px board tiles; 6px buttons, icon buttons, inputs, selects, tabs, rows and code blocks; 8px cards, composer, menus and command menu; 12px dialogs and the Setup card. Round stays only for avatars, switches, dots and the comment send button.

| Component | File in `apps/web/src/components/` | Change |
| --- | --- | --- |
| Button | `button.css` | Radius 6px, also for icon buttons. No shadow. Primary: `--accent` with white text. Secondary: `--btn` with a hairline border |
| Tab | `button.css` (`data-variant="tab"`) | 28px high, 13px/500, 10px side padding, no border or shadow. Rest: `--fg-3`, no fill. Active: `--selected` fill, `--fg` text |
| Badge | `badge.css`, `badge.tsx` | 24px high, radius 4px, padding `0 6px 0 4px`. Labels: `--neutral-tint` fill, no border. Sub-issue progress: 1px `--chip-line` border, no fill |
| Keycap | `keycap.css` | `--neutral-tint` fill, no border, radius 4px, text `--fg-2` |
| Input | `field.css` | `--btn` fill, 1px `--border-solid-thin` border, radius 6px. Focus: 2px `--accent`, with no layout shift |
| Board tile | `space-icon.tsx`, `SpaceCrumb` in `breadcrumbs.tsx` | Solid tile, white initial. Pick blue, purple or teal by a stable hash of the board id, so one board has one color everywhere |
| Avatar | `avatar.tsx` | Photo as today. Initials: `--neutral-tint` fill, `--fg-2` text |

**Icons** (`icons.tsx`):

- `StatusIcon`: same shapes, new `--st-*` colors.
- `LabelDot`: `LABEL_COLORS` becomes the `--label-*` variables in the same order (red, orange, yellow, green, teal, blue, purple, pink). The hash stays, so a label keeps its hue. Check other users of `hue()`, such as `LabelChip.Dot`: they get a CSS variable now, not a hex value.
- `TypeDot` becomes a 16px tile, radius 3px, white glyph, 16×16 viewBox. Keep the `title`: on cards the icon is the only place that names the type.
  - Task (`--type-task`): `M5 5.25H11M5 8H11M5 10.75H8.5`, stroke 1.5. Lines on purpose: Jira's tick looked like a ticked checkbox.
  - Epic (`--type-epic`): `M9.2 2.8L4.4 8.9H7.5L6.8 13.2L11.6 7.1H8.5Z`, filled
  - Story (`--type-story`): `M5 4H11V12.4L8 9.9L5 12.4Z`, filled
  - Bug (`--type-bug`): a filled circle, center 8 8, radius 3.2
  - Other types were not designed. Use the Task glyph on the closest `--label-*` hue from today's `TYPE_COLOR`, and check that white reaches 3:1.
- `PriorityIcon`: chevrons instead of bars. 14×14 viewBox, stroke 2, round caps and joins.
  - Urgent/Highest, `--label-red`: `M2.5 7L7 3L11.5 7` and `M2.5 11.5L7 7.5L11.5 11.5`
  - High, `--label-red`: `M2.5 9L7 5L11.5 9`
  - Medium, `--label-orange`: `M2.5 5H11.5` and `M2.5 9H11.5`
  - Low/Lowest, `--label-blue`: `M2.5 5L7 9L11.5 5`
  - No priority: keep today's three dashes.

**New: `StatusLozenge`**, used in board column headers and as the status control in the issue summary. 24px high, radius 4px, padding `0 8px 0 6px`, gap 6px: `StatusIcon` plus the name in 12px/500. Fill `--st-*-tint`, text `--st-*-text`. Jira statuses are free text, so resolve the colors with the same matching `StatusIcon` uses. For the rest (Backlog, QA, Hold, Canceled) use `color-mix(in srgb, <icon color> 16%, transparent)` with `--fg` text.

## 4. App frame, sidebar, header, logo

**Frame** (`App.tsx`, `Shell`): the content is no longer a floating panel. Remove the 8px margins, rounded corners, border and shadow from `<main>`. Put a 1px `--frame` line between sidebar and content. The boot shell in `index.css` (`#loading-panel`) copies this shape, so change it too, or the app jumps on load. Check the rules for the collapsed sidebar and for windows under 880px.

**Sidebar** (`index.css` `.sidebar-*`, `features/navigation/sidebar-link.tsx`): 244px wide, 28px rows, radius 6px, 10px left padding, 13px/500. No lines between sections. Search and Create are 28px with radius 6px; Create has a `--btn` fill and a hairline border.

**Board header** (`features/navigation/app-chrome.tsx`, `breadcrumbs.tsx`): 48px high, no bottom line. Board name 15px/600 in `--fg`. "New issue" is a primary button with a plus icon.

**View tabs:** a 44px row with a 1px `--frame` bottom line. The filter, display and details buttons are 28px secondary icon buttons.

### Logo: replace it everywhere

The old "Notch" mark goes away completely. Search the repo for `M8 1.519` (its path) and `notch` to find every copy. Known places:

| Where | File | New |
| --- | --- | --- |
| Sidebar | `NotchMark` in `app-chrome.tsx` | `lira-icon.svg`, 20px |
| Setup | `SetupMark` in `setup-wizard.tsx` | 40px, 12px gap to the name |
| Loading screen | `#loading-logo` in `index.html` | 32px, in color. Remove the gray `fill` rule in `index.css`; keep the fade-in |
| Boot error screen | `BootMark` in `boot-screen.tsx` | 32px, same as the loading screen |
| Favicon | `assets/notch/favicon.svg`, `favicon.ico`, `png/favicon-*.png` | `lira-icon.svg`. The blue tile works on light and dark tabs, so the theme switch inside the SVG goes |
| Unread favicon | `UNREAD_FAVICON_SVG` in `favicon-badge.ts` | Same icon plus the red dot at the top right, with a small gap around the dot so it reads on blue |
| iOS and PWA | `apple-touch-icon.png`, `png/icon-*.png`, `site.webmanifest` | For the touch and maskable icons, let the blue fill the whole square and keep the white mark inside the middle 80% |
| Social picture | `png/social-avatar-800.png` | Blue fills the whole square |
| macOS app | `apps/desktop/icons/app-icon.svg`, `icon.icns` | `lira-app-icon.svg` as it is |
| macOS dev app | `apps/desktop/icons/dev-app-icon.svg`, `dev-icon.png` | New white mark on the existing orange tile, so dev and release stay easy to tell apart |
| Browser extension | `apps/browser-extension/icons/*` | `lira-icon.svg` and PNGs |

- In React, make one `LiraLogo` component with a `size` prop. Two logos can be on one page, so give each its own gradient id (`useId`).
- Render the PNGs from the SVG with the Playwright Chromium that is already a dev dependency, and `icon.icns` with `iconutil` on macOS. Don't add a package. Without macOS, leave `icon.icns` and say so.
- Rename `assets/notch/` to `assets/logo/`, delete the old SVGs and PNGs that nothing uses, update the kit's README, and remove `--logo-ink` and `--logo-accent` from `index.css`.
- `theme-color` in `index.html` (two meta tags and the inline script) and in `site.webmanifest`: light `#fcfcfd`, dark `#09090b`. Search for `0B0B0E` to find other copies.
- Look at the 16px favicon yourself. The three thin cuts are under 1px wide there. If they turn to mush, say so in your report: a simplified small version would be a design task.

## 5. Board

`routes/board-view.tsx`, `routes/board-column.css`

**Columns:** 348px wide, no gap, no fill, 1px `--frame` line on the right from the tab row to the bottom. 6px padding left of the first column. Header 46px, padding `0 8px 0 12px`: lozenge, count (13px/500, `--fg-3`), then ⋯ and +. Cards sit 12px in from both sides, 8px apart.

**Card:** `--card`, radius 8px, 12px padding, 10px between blocks, `--card-shadow`. From top to bottom:

1. Title, 13px/500 on 16px lines, two lines at most
2. Labels, then the other property badges, then sub-issue progress
3. Footer, 8px gaps: type icon, key (12px/500, `--fg-2`), date (12px, `--fg-3`), then on the right priority (14px) and assignee (20px)

- Hide the status icon while the board is grouped by status, because the column already says it. Show it before the title in any other grouping.
- "Display properties" still decides what shows. Due date, epic, milestone, sprint, pull requests and links are not in the mock-ups: keep them as badges in row 2.
- Hover: `--card-hover`. Selected: tint, normal border.

Swimlanes and "Hidden columns" were not designed. Give them the new colors and make sure they still line up with 348px columns.

## 6. List

`routes/board-view.tsx` (`ListGroup`, `GroupHeading`, `IssueList`, `IssueRow`)

**Spacing:** 10px at the sides, 12px above the first group, 16px between groups.

**Group header:** 36px, radius 6px, 8px side padding, 10px gaps, filled with `--st-*-tint` over an opaque `--panel`. Caret (16px slot, down = open, right = closed), status icon, name and count in 12px/500 `--st-*-text`, and + on the right. It still sticks to the top. Groupings without a status use `--neutral-tint`.

**Row:** 36px (today 44: also change `estimate={44}`), 8px side padding, 10px gaps:

| Slot | Size |
| --- | --- |
| Caret, only if the issue has sub-issues. The slot is always there | 16px |
| Priority | 14px |
| Key, 13px/500 `--fg-3`, tabular numbers | 64px, grows for long keys |
| Status icon, only if the list is not grouped by status | 14px |
| Title, 13px/500 `--fg`, cut off with an ellipsis. Type icon before it for every type but Task. Sub-issue progress after it | fills the row |
| Other property badges | their content |
| Labels, no chip fill, starting at the same x in every row | 170px |
| Assignee | 18px |
| Date, 12px `--fg-3`, right-aligned | 42px |

**Separator:** 1px `--row-line` at the bottom of a row, from the priority icon (x = 34) to 8px before the end. None under the last row of a group. Draw it inside the row so the height stays 36px.

**Sub-issue row:** the content moves 24px to the right. A 1px `--line-3` line runs down under the parent's caret, unbroken across all its children. Key and title are 13px/400, the title in `--fg-2`. It **always** shows its own status icon, because it can differ from the group. Its separator starts at x = 58.

### New behaviour A: open and close parents

`listSections` already nests sub-issues. New is a caret per parent.

- Open by default, so nothing disappears after the update. Remember closed parents per board, like collapsed groups, in browser preferences. Never write them to Jira.
- Children of a closed parent must also leave `flatVisibleKeys`, or `j`/`k` moves onto rows nobody can see.
- If the selected row is inside a parent that closes, select the parent.
- The caret is a real button: `aria-expanded`, a name such as "Collapse sub-issues of ENG-118". A click must not open the issue. Don't invent a shortcut.
- The group count stays what it is today.

### New behaviour B: later groups stay in view

With 48 to-dos, the other statuses are far below the fold. You can't see that they exist or how full they are, and getting there means a long scroll. A strip at the bottom of the list shows the group headers that are still below the visible area (Figma `10:22181`). Confirmed by the user.

- It has the same 36px headers, 4px apart, padding `8px 10px 10px`, `--panel` background and a 1px `--frame` line on top.
- **Show a group only while its own header is below the visible area.** Short lists never show the strip. At the end of the list it is empty and gone.
- Clicking a header scrolls to that group and opens it if it was closed. Its + creates an issue in that group.
- CSS `sticky` can't do this, because each header is held inside its own section. Put the strip outside the scroller and watch the real headers with one `IntersectionObserver`.
- Avoid flicker: the strip makes the list shorter, which can move a header in or out of view. Measure against the full height, strip included.
- The strip repeats headers that are already in the page. Make it a labelled `nav` of buttons and keep it out of the `j`/`k` focus chain.
- Use it only when grouping by status. Assignee or label groupings can have dozens of groups.

## 7. Issue panel and inbox pane

`routes/issue-view.tsx`, `index.css` (`.issue-detail*`, `.issue-copy-toolbar`), `components/property-trigger.css`

This is the narrow layout, `@container issue-detail (width < 820px)`. For the full page above 820px, see section 9.

Everything is on one background (`--panel`). Side padding is 24px, and the left and right edges line up from the header down to the composer. From top to bottom:

1. **Header**, 44px, no bottom line.
2. **Title row**, 12px below it: title 24px/600 on 32px lines, with the three copy buttons (28px, radius 6px, 1px border) to its right, on the first line. The toolbar is no longer absolutely positioned.
3. **Status line**, 16px below, 16px gaps: status lozenge, priority with its name, assignee with name. No labels in front of them. All three still open their menus.
4. **Fields**, 16px below, rows at least 32px high: an 84px label (12px/500, `--fg-3`), then the value. Issue type and Epic share a row; then Labels; then Pull requests. Due date, milestone, sprint and estimate exist in the app but not in the mock-up: add them as rows of the same kind when they apply.
5. **Divider**, 1px `--line`, within the side padding.
6. **Description** and everything after it, as today. Code block: `--app` fill, hairline border, radius 6px.

"Add reaction", "+ Add sub-issues" and the activity rows start exactly at the 24px edge.

**Inbox list** (`routes/inbox.tsx`): 55px rows with no lines between them. Selected: `--selected`, radius 6px. "Inbox" title 15px/600.

## 8. Command menu and Setup

**Command menu** (`index.css` `.command-menu`, `.palette`): 720px, radius 8px, `--menu`, `--shadow-high`, with `--modal-overlay` over the page behind it. One line under the search field, none between groups. Highlighted row: `--selected`, radius 6px. All other menus get the same highlight through `--menu-sel`.

**Setup** (`features/setup/setup-wizard.tsx`): page `--app`; one 520px card in `--panel` with a 1px `--frame` border, radius 12px and a faint shadow. Remove the inner boxes around the account, the board list, "Send edits to Jira" and "Keep API token in". Card padding is `20px 24px`, with 20px between blocks. Board rows: 48px, 10px side padding, radius 6px, 4px apart; picked rows use `--selected`. The empty checkbox uses `--border-solid-thin`. Step 1 and the error states were not designed: same card, same rules.

## 9. Not in Figma: derive these

These screens have no mock-up on purpose, because every part of them is already designed above. Keep their layout, content and behaviour, and apply the recipe.

| Screen | Recipe |
| --- | --- |
| **My issues**, person pages, saved views | The board and list from sections 5 and 6, unchanged. Their tabs are view tabs |
| **Issue as a full page** (820px and wider) | Header, title row with copy buttons, description and activity as in section 7. The properties rail stays on the right, on the same background, split off by one 1px `--frame` line. Rail headings 12px/500 `--fg-3`, rows 28px with radius 6px, status as a lozenge. No status line under the title: the rail already shows it |
| **Create issue** | Dialog on the popup surface, radius 12px, `--modal-overlay` behind it. Title and description without boxes. Property chips are small secondary buttons (24px, radius 6px), the status chip is a lozenge. "Create issue" is the primary button |
| **Epics, list** | List rows from section 6: 36px, `--row-line` separators, `--hover-tint`, `--selected`. The epic tile replaces the layers icon. Column titles: 36px, 12px/500 `--fg-3`, no fill, one `--row-line` below. Group headers as in section 6 |
| **Epics, board** | Columns split by vertical lines, cards from section 5 |
| **Settings** | Rail `--app`, content `--panel`, active entry `--selected`. `.settings-card` loses its fill, border and shadow: rows sit directly on the content, split by `--row-line`, lined up with the section title. Replace the hard-coded `--settings-*` colors in `preferences.css` with the tokens |
| **Filter, display and property menus** | Popup surface, radius 8px, rows with `--selected` and radius 6px. Layout switch: same style as view tabs. Display property chips: on = `--selected` fill with `--fg` text, off = hairline border with `--fg-3` text |
| **Sprints** | Sprint list as list rows. Section headers use `--neutral-tint`. Burn-up lines use `--st-done`, `--st-progress` and `--fg-4` |
| **Board and view details** (side panel) | No boxes: headings and spacing instead of bordered cards |
| **Hover cards, toasts, tooltips** | Popup surface, radius 8px (tooltips 6px), `--shadow-high`, hairline border |
| **Empty, loading and error states** | Text in `--fg-3`, drawings in `--fg-4`, one secondary button |

If a recipe doesn't fit what you find, use the rules in section 2, pick the simplest option and note it in your report. Don't stop for it.

## 10. Order of work

One commit per step, with the app working after each:

0. Agent rules (section 0)
1. Tokens and `[data-elevation]` blocks
2. Base components and icons
3. Frame, boot shell, sidebar, header, tabs
4. Logo, everywhere
5. Board
6. List look
7. List behaviour A, then B
8. Issue panel and inbox
9. Command menu and Setup
10. The derived screens, one by one

## 11. Done when

- [ ] `AGENTS.md` points to this file for visuals and to Linear only for behaviour.
- [ ] All seven screens match Figma in light **and** dark at 1440×900.
- [ ] Every screen in section 9 has been looked at in both themes.
- [ ] No left bars, underlined tabs or colored outlines mark a selection anywhere.
- [ ] The old logo is gone: a search for `M8 1.519` finds nothing.
- [ ] Rows never show through the sticky group header or the bottom strip while scrolling.
- [ ] `j`/`k`, arrows, Enter, Escape and Space work on board and list, also with closed parents. There is never more than one `[data-selected='true']` and one `[data-focus-visible='true']`.
- [ ] The focus ring is visible on every control, in both themes.
- [ ] A status group with 300+ issues scrolls smoothly, and the strip doesn't flicker.
- [ ] Drag and drop works between columns, between list groups and for sub-issues.
- [ ] No jump between the boot shell and the app, with the sidebar open and closed.
- [ ] Checked at 1440, 1024, 800 and 390px wide.
- [ ] Unit tests cover the closed-parent logic (visible keys, moving the selection). Existing `aria-label`s are unchanged: the e2e tests depend on them.
- [ ] `bun run check:all` passes. If Java or the TLA+ tools are missing, run typecheck, lint, `bun test`, build and `bun run test:e2e`, and say what you skipped.

Report back with screenshots of the seven screens and the derived screens in both themes, and everything that differs from this file and why.

## 12. Decisions

| Topic | Decision |
| --- | --- |
| Agent rules in `AGENTS.md` | Change them first. Approved |
| Pinned statuses at the bottom of the list | Only when groups are out of view, only for status grouping. Approved |
| New logo | Everywhere: app, loading screen, favicon, desktop, extension. Approved |
| Screens without a mock-up | Derived from section 9. Approved |
| Status icon on cards and list rows | Hidden while grouped by status. The user can still change this |
| Light card color | White, not palette step 3. The user can still change this |
| Labels before status, priority and assignee | None. The user can still change this |
