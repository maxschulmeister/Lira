# Description editor

A user edits an issue description in the rich text editor. Changes autosave to Jira as Atlassian Document Format (ADF) and survive a reload.

## Sub-features

- `desc-autosave`: typing in `Issue description` saves to Jira after the idle debounce without blurring or clicking a submit button.
- `desc-rich-blocks`: headings, lists, checklists, code blocks, tables, and links round-trip through Jira ADF.

## How to get to it (user POV)

- Open an issue and click inside the `Issue description` textbox below the title.

## Driving it with browse (real Jira)

Preconditions:

- `verify.sh doctor` passes, and SAM1-9 (`Optimize Performance of the Application`) is open.
- Record Jira first: `verify.sh jira '/rest/api/3/issue/SAM1-9?fields=description' > $D/desc-before.json`.

- **Wait for editor ready.** Locate textbox `Issue description` and wait until its `aria-busy` attribute is not `"true"` (the editor chunk has loaded).
- **Edit and autosave.** Click the final paragraph text (`The goal is to ensure that the application runs smoothly, even under heavy load.`), press `End`, and type a unique suffix such as ` Live map check.`. Pause 1.5 s for debounce, then wait for `Jira save status` to read `Saved to Jira`.
- **Read back and reload.** Confirm `verify.sh jira '/rest/api/3/issue/SAM1-9?fields=description'` includes the typed suffix. Reload the page and confirm `Issue description` still shows it.
- **Put back.** Wait until `aria-busy` is not `"true"`, click the suffix text, press `End`, backspace the exact suffix length, wait for `Saved to Jira`, and confirm `verify.sh jira '/rest/api/3/issue/SAM1-9?fields=description'` matches `$D/desc-before.json`.

## Gotchas

- Always wait for `aria-busy` to clear before clicking into `Issue description`. Typing into the read-only stand-in while the editor chunk loads is ignored.
