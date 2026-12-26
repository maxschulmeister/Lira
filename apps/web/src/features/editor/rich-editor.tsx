/* oxlint-disable react/refs -- Imperative editor/menu snapshots use refs and explicitly trigger renders when their visible state changes. */
import { matchesKeyboardEvent, parseHotkey, useHotkey } from "@tanstack/react-hotkeys";
import { adfToText } from "../../state/document-text";
import { discardLateMedia, documentHasMedia, lateMediaDiscarded } from "@lira/shared/document";
import { Button } from "../../components/button";
import { Toolbar } from "../../components/toolbar";
import { EditorActions, EditorArea, EditorFrame, presentations } from "./editor-frame";
import { Icon } from "../../components/icons";
import { Text } from "../../components/text";
import { mediaCaretPlugin } from "./media-caret";
import { mediaUploads, mergeLateMedia, type LateMedia } from "./editor-media-upload";
import { editorBindings, editorKey } from "./editor-bindings";
import {
  activeMention,
  dismissMention,
  insertIssueReference,
  insertMention,
  issueReferenceRules,
  mentionPlugin,
} from "./mentions";
import { CaretMenu, MentionMenu, searchPeople } from "./mention-menu";
import { activeEmoji, dismissEmoji, emojiPlugin, emojiRules, insertEmoji } from "./emoji";
import { EmojiMenu } from "./emoji-menu";
import { inlineRules } from "./editor-inline-rules";
import { linkPlugin, linkSelected } from "./editor-links";
import { LinkPopover } from "./link-popover";
import { activeSlash, dismissSlash, matchingSlashCommands, slashPlugin } from "./slash-commands";
import { setList, taskBackspace, taskEnter, taskIds, taskItemView, toggleTask } from "./editor-checklist";
import { blockRules, calloutBackspace, dividerKey, headingBackspace, insertDivider, lineBreak, slashTipPlugin } from "./editor-blocks";
import { EditorIcon, type EditorGlyph } from "./editor-icons";
import { ActionMenu } from "../../components/action-menu";
import { activeLinkPaste, dismissLinkPaste, linkPasteActions, pastePlugin } from "./editor-paste";
import { get } from "../../state/store";
import { jiraIssueURL } from "../issue/issue-urls";
import { rememberSelectionCreate } from "../../state/selection-create";
import { beginCreate } from "../../state/issue-actions";
import { usePlacement } from "../../components/menu-surface";
import { useCommand } from "../navigation/commands";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import {
  EditorState,
  NodeSelection,
  Plugin,
  Selection,
  type Command,
  type Transaction,
} from "prosemirror-state";
import type { Node as ProseMirrorNode } from "prosemirror-model";
import { dropOpenedLine, leavesForTitle, placeCaret, withoutOpenedLine } from "./editor-title-flow";
import { FOCUS_AT_EVENT, focusTitleAtEnd, type FocusAt, type PreviousInput } from "./title-flow";
import { mediaNodeView, type MediaNodeView } from "./media-node-view";
import { expandNodeView } from "./expand-node-view";
import { codeBlockNodeView } from "./code-block-view";
import { smartLinkNodeView } from "./smart-link-view";
import { codeBlockKeys, codeHighlightPlugin } from "./code-block-editing";
import type { Attachment } from "@lira/shared/attachment-media";
import { EditorView, type NodeViewConstructor } from "prosemirror-view";
import { baseKeymap, chainCommands, toggleMark } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { history, redo, undo } from "prosemirror-history";
import { splitListItem } from "prosemirror-schema-list";
import { moveColumn, moveRow, tableResizing } from "./editor-table";
import { TableControls } from "./table-controls";
import { DocumentLinkCards } from "./document-link-cards";
import { tableEditing } from "prosemirror-tables";
import {
  codeDown,
  codeEnter,
  floatingPlacement,
  issueFromText,
  referenceSelection,
  linkRanges,
  markdownRules,
  moveBlock,
  expandTitlePlugin,
  toggleExpand,
  pasteLink,
  setBlock,
  shiftTab,
  shiftTabInside,
  tabInside,
  tab,
  toggleQuote,
} from "./editor-commands";
import {
  fromEditorDocument,
  richSchema,
  toEditorDocument,
  type AdfDocument,
} from "./rich-document";

/** Shared content, persistence and interaction contract for every editor presentation. */
export type RichEditorProps = {
  initial: unknown;
  /** Keeps local copies of picked files, which the editor places at once. */
  onFiles?: (files: File[]) => Promise<Attachment[]>;
  /** Sends a placed file on (to Jira); a rejection takes it out of the document with Linear's upload error toast. */
  onUpload?: (file: Attachment, picked: File) => Promise<unknown>;
  issueKey?: string;
  /** The issue whose people @mentions suggest, when it differs from `issueKey` (a sub-issue draft suggests its parent's). */
  mentionIssue?: string;
  attachments?: Attachment[];
  label?: string;
  id?: string;
  autoFocus?: boolean;
  expanded?: boolean;
  placeholder?: string;
  saveLabel?: string;
  /** Save stays off while the content is empty (comment composers always are). */
  required?: boolean;
  cancelLabel?: string;
  /** The verbs in the "⌘↵ save · Esc cancel" hint. */
  hint?: { save: string; cancel: string };
  onChange?: (doc: AdfDocument) => void;
  onBlur?: (doc: AdfDocument) => void;
  onSave?: (doc: AdfDocument) => void;
  onCancel?: () => void;
  /** Identifies the content (issue description, a document) so media that finishes uploading after this editor closed reaches the editor showing it now, or onLateMedia when none is open. */ scope?: string;
  /** Receives a function that applies the late media to the content as it is now. */ onLateMedia?: (
    merge: (current: unknown) => AdfDocument,
  ) => void;
  /** Tab outside a list, table or code block moves focus on (Linear's create composer) instead of staying in the editor. */ tabLeaves?: boolean;
  /** The title above this description (Linear's `previousInputRef`): ↑ at the very start goes back to its end. */
  previousInput?: PreviousInput;
  /** Enter (rather than ⌘/Ctrl+Enter) submits, from the account's "Send comments on…" preference. Shift+Enter still breaks
   *  the line, and Enter still opens a new line inside a code block, list or checklist. */
  submitOnEnter?: boolean;
};

const editorChords = editorBindings.map((binding) => ({ ...binding, chord: parseHotkey(binding.hotkey) }));

/** The menus that open at the caret, each with its Esc. */
const caretMenus = [
  [activeMention, dismissMention],
  [activeSlash, dismissSlash],
  [activeEmoji, dismissEmoji],
  [activeLinkPaste, dismissLinkPaste],
] as const;

/** One look for every formatting and link control: Linear's borderless medium Button, pressed while its mark or block is on. */
const ToolbarButton = (props: ComponentProps<typeof Button>) => <Button variant="borderless" size="medium" {...props} />;
/** Linear's icon-only toolbar items are 28px squares with no text padding (its marks, link and overflow). */
const TOOLBAR_ICON = "w-7 px-0";

type DropdownOption = { id: string; name: string; icon?: EditorGlyph; run: () => void };
/** Linear's toolbar dropdown (AAe), for text styles and lists alike: the current option (its icon or its name) over a chevron,
 * opening a menu of the options with their keys, the current one checked. */
function ToolbarDropdown({
  label,
  options,
  current,
  show,
  disabled,
  open,
  onOpenChange,
}: {
  label: string;
  options: DropdownOption[];
  current?: string;
  show: "icon" | "name";
  disabled?: boolean;
  /** Owned by the editor: its menu takes focus, and the selection toolbar stays up while one is open. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const button = useRef<HTMLButtonElement>(null),
    shown = options.find((o) => o.id === current) ?? options[0]!;
  return (
    <>
      <ToolbarButton
        ref={button}
        // Linear's own label for the style trigger names the style it shows (`Text style: Regular text`), whose glyph is 46 wide.
        aria-label={label === "Text style" ? `${label}: ${shown.name}` : label}
        tooltip={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        // Its wrapper takes the press a disabled button would swallow, so the toolbar can keep the text focused.
        disabledReason={disabled ? "Not available here" : undefined}
        onClick={() => onOpenChange(!open)}
        // Linear's toolbar dropdowns are 46 wide: a 16px glyph, its 12px chevron 2px after, 10px before and 6px after (its
        // borderless items carry no border; ours would add a hairline to that sum).
        className="gap-0.5 border-0 pr-1.5 pl-2.5"
      >
        {show === "icon" && shown.icon ? <EditorIcon name={shown.icon} /> : shown.name}
        <span aria-hidden className="grid rotate-90 place-items-center">
          <Icon name="chevron" size={12} />
        </span>
      </ToolbarButton>
      {open && (
        <ActionMenu
          label={label}
          anchor={button.current}
          highlight="first"
          close={() => onOpenChange(false)}
          entries={options.map((option) => ({
            name: option.name,
            selected: option.id === current,
            shortcut: editorKey(option.id),
            image: option.icon && <EditorIcon name={option.icon} />,
            run: option.run,
          }))}
        />
      )}
    </>
  );
}

export type EditorPresentation = "framed" | "inline" | "document" | "comment" | "composer" | "edit";
export type EditorEngineProps = RichEditorProps & {
  presentation: EditorPresentation;
  /** Input the loader's stand-in took before this chunk arrived: text continues where the content ends, then ⌘↵ saves. */
  early?: { text: string; submit: boolean };
};
export function RichEditor(props: EditorEngineProps) {
  const presentation = presentations[props.presentation];
  const host = useRef<HTMLDivElement>(null),
    frame = useRef<HTMLDivElement>(null),
    view = useRef<EditorView | null>(null),
    latest = useRef(props);
  latest.current = props;
  const mediaViews = useRef(new Set<MediaNodeView>()),
    fileInput = useRef<HTMLInputElement>(null),
    staged = useRef<Attachment[]>([]);
  const upload = useRef<ReturnType<typeof mediaUploads> | null>(null),
    toolbar = useRef<HTMLDivElement>(null),
    mentionKeys = useRef<((event: KeyboardEvent) => boolean) | null>(null),
    // The empty line Enter in the title opened at the start, until the editor is left.
    openedLine = useRef(false);
  const mediaContext = () => ({
    issueKey: latest.current.issueKey,
    attachments: [
      ...new Map(
        [...(latest.current.attachments ?? []), ...staged.current].map((file) => [file.id, file]),
      ).values(),
    ],
  });
  const [, refresh] = useState(0),
    [linkOpen, setLinkOpen] = useState(false),
    [toolbarMenu, setToolbarMenu] = useState<"Text style" | "List" | "Show more" | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false),
    [uploadNotice, setUploadNotice] = useState("");
  // Linear sends while a pasted file is still uploading; locally we send once the save finishes. A failed file still blocks until Retry.
  // A deferred send consumes this editor's late media (Opus review 4): its files went out with the post, so they never return to a draft.
  const save = (deferred = false): void => {
    const uploads = upload.current;
    if (uploads?.busy()) {
      void uploads.idle().then(() => {
        if (!uploads.busy()) save(true);
      });
      return;
    }
    if (view.current) {
      const doc = fromEditorDocument(view.current.state.doc);
      if (
        (latest.current.required || latest.current.presentation === "comment") &&
        !adfToText(doc).trim() &&
        !documentHasMedia(doc)
      )
        return;
      if (deferred && latest.current.scope) discardLateMedia(latest.current.scope);
      latest.current.onSave?.(doc);
    }
  };
  // Built before paint, so the editor replaces its stand-in (or an earlier revision) in one frame: the content never
  // collapses to an empty host, and a scroll made meanwhile is never clamped (BJ-193).
  useLayoutEffect(() => {
    let mine: EditorView | null = null,
      detached = false,
      // The document onChange last reported; a change that reports the same one (the title opening its line) is none.
      reported: ProseMirrorNode | null = null;
    const uploads = mediaUploads(
      () => mine,
      {
        keep: async (files) => {
          if (!latest.current.onFiles) throw new Error("File uploads are unavailable here");
          const saved = await latest.current.onFiles(files);
          staged.current.push(...saved);
          return saved;
        },
        upload: (file, picked) => latest.current.onUpload?.(file, picked) ?? Promise.resolve(),
      },
      setUploadBusy,
      setUploadNotice,
    );
    upload.current = uploads;
    const editor = new EditorView(host.current!, {
      state: EditorState.create({
        schema: richSchema,
        doc: toEditorDocument(latest.current.initial),
        plugins: [
          // One menu at a caret at a time, so the three triggers share the menu's key forwarding.
          mentionPlugin((_view, event) => mentionKeys.current?.(event) ?? false),
          slashPlugin((_view, event) => mentionKeys.current?.(event) ?? false),
          emojiPlugin((_view, event) => mentionKeys.current?.(event) ?? false),
          pastePlugin({
            keys: (_view, event) => mentionKeys.current?.(event) ?? false,
            upload: () => (latest.current.onFiles ? uploads.enqueue : null),
            site: () => get().site,
          }),
          // After the caret menus, so ↑ in an open menu stays the menu's.
          new Plugin({
            props: {
              handleKeyDown: (editor, event) => {
                const previous = latest.current.previousInput;
                return (
                  !!previous &&
                  leavesForTitle(editor.state, event.key, previous.arrows) &&
                  focusTitleAtEnd(previous.element())
                );
              },
            },
          }),
          mediaCaretPlugin(),
          uploads.plugin,
          markdownRules,
          expandTitlePlugin,
          inlineRules,
          linkPlugin(),
          blockRules,
          // Linear's "Type / for commands…" on an empty line, in the description and the comment/reply composers
          // (enableSlashCommandHintPlaceholder); not in the create modal or an in-place edit.
          ...(latest.current.presentation === "document" || latest.current.presentation === "comment"
            ? [slashTipPlugin]
            : []),
          emojiRules,
          issueReferenceRules((key) => (get().issues.has(key) ? jiraIssueURL(key) : null)),
          history(),
          taskIds,
          codeHighlightPlugin(),
          keymap(codeBlockKeys),
          keymap({
            Enter: chainCommands(
              codeEnter,
              dividerKey(true),
              taskEnter,
              splitListItem(richSchema.nodes.listItem!),
              // "Send comments on… Enter" submits a comment; in a code block, list or checklist, Enter keeps its structure
              // (codeEnter/taskEnter/splitListItem above take it first), so the submit only replaces the plain paragraph break.
              // Read at key-press time so a change applies to the next press, not just the editor's first render.
              () => {
                if (!latest.current.submitOnEnter) return false;
                save();
                return true;
              },
              baseKeymap.Enter!,
            ),
            "Shift-Enter": lineBreak,
            // With no Save here (the description), ⌘↵ reaches the editor: it ticks a checklist item.
            "Mod-Enter": toggleTask,
            Backspace: chainCommands(taskBackspace, headingBackspace, calloutBackspace),
            ArrowDown: chainCommands(codeDown, dividerKey(false)),
            Tab: (...args) => (latest.current.tabLeaves ? tabInside(...args) : tab(...args)),
            "Shift-Tab": (...args) =>
              latest.current.tabLeaves ? shiftTabInside(...args) : shiftTab(...args),
          }),
          keymap(baseKeymap),
          tableResizing(),
          tableEditing(),
        ],
      }),
      nodeViews: {
        expand: expandNodeView,
        codeBlock: codeBlockNodeView,
        taskItem: taskItemView,
        mention: smartLinkNodeView as NodeViewConstructor,
        inlineCard: smartLinkNodeView as NodeViewConstructor,
        blockCard: smartLinkNodeView as NodeViewConstructor,
        embedCard: smartLinkNodeView as NodeViewConstructor,
        ...Object.fromEntries(
        ["mediaSingle", "mediaGroup", "media", "mediaInline"].map((type) => [
          type,
          (node, editor, getPos) => {
            const media = mediaNodeView(
              node,
              () => ({
                ...mediaContext(),
                onSelect: () => {
                  const pos = getPos();
                  if (pos !== undefined) {
                    editor.dispatch(
                      editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pos)),
                    );
                    editor.focus();
                  }
                },
              }),
              () => mediaViews.current.delete(media),
              (raw) => {
                const pos = getPos();
                if (pos !== undefined)
                  editor.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { raw }));
              },
            );
            mediaViews.current.add(media);
            return media;
          },
        ]),
        ),
      },
      attributes: {
        ...(props.scope ? { "data-scope": props.scope } : {}),
        role: "textbox",
        "aria-label": props.label ?? "Issue description",
        "aria-multiline": "true",
        id: props.id ?? "",
        class: "rich-content rich-doc",
      },
      handlePaste(editor, event) {
        const files = [...(event.clipboardData?.files ?? [])];
        if (!files.length && pasteLink(event.clipboardData?.getData("text/plain") ?? "")(editor.state, editor.dispatch)) {
          event.preventDefault();
          return true;
        }
        if (!files.length || !latest.current.onFiles) return false;
        event.preventDefault();
        uploads.enqueue(files);
        return true;
      },
      handleDrop(editor, event) {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (!files.length || !latest.current.onFiles) return false;
        event.preventDefault();
        uploads.enqueue(
          files,
          editor.posAtCoords({ left: event.clientX, top: event.clientY })?.pos,
        );
        return true;
      },
      handleDOMEvents: {
        blur: (editor) => {
          if (openedLine.current) {
            openedLine.current = false;
            const drop = dropOpenedLine(editor.state);
            if (drop) editor.dispatch(drop);
          }
          latest.current.onBlur?.(fromEditorDocument(editor.state.doc));
          refresh((n) => n + 1);
          return false;
        },
        focus: () => {
          refresh((n) => n + 1);
          return false;
        },
      },
      dispatchTransaction(tr) {
        const next = editor.state.apply(tr);
        editor.updateState(next);
        refresh((n) => n + 1);
        if (!tr.docChanged || detached) return;
        const doc = withoutOpenedLine(next.doc, openedLine.current);
        if (doc.eq(reported ??= tr.before)) return;
        reported = doc;
        latest.current.onChange?.(fromEditorDocument(doc));
      },
    });
    view.current = mine = editor;
    // The first render had no view; render again before paint so the placeholder and toolbar reflect the loaded content.
    refresh((n) => n + 1);
    const mountedAt = performance.now();
    if (props.autoFocus) {
      // Continue where the content ends: a restored draft, or the @mention a reply starts with.
      editor.dispatch(editor.state.tr.setSelection(Selection.atEnd(editor.state.doc)));
      if (props.early?.text) editor.dispatch(editor.state.tr.insertText(props.early.text));
      editor.focus();
    }
    if (props.early?.submit) save();
    const input = (event: Event) => uploads.enqueue((event as CustomEvent<File[]>).detail);
    // The title above handing over the caret (title-flow.ts).
    const focusAt = (event: Event) => {
      event.preventDefault();
      const tr = placeCaret(editor.state, (event as CustomEvent<FocusAt>).detail);
      // Set first, so the line's own transaction is reported as no change.
      openedLine.current = tr.docChanged;
      editor.dispatch(tr);
      editor.focus();
    };
    const late = (event: Event) => {
      const merged = mergeLateMedia(
          fromEditorDocument(editor.state.doc),
          (event as CustomEvent<LateMedia>).detail,
        ),
        doc = toEditorDocument(merged);
      if (!doc.eq(editor.state.doc))
        editor.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, doc.content));
    };
    editor.dom.addEventListener("attach-files", input);
    editor.dom.addEventListener("late-media", late);
    editor.dom.addEventListener(FOCUS_AT_EVENT, focusAt);
    // A file still saving when the editor unmounts (paste, then Back) is placed in the detached editor. Its old copy of the content is never saved wholesale:
    // only the new media goes to the editor now showing this content (reopened and maybe edited), or to onLateMedia. Unscoped editors keep reporting through onBlur.
    return () => {
      detached = true;
      // Off the page at once; it keeps working detached until its uploads settle. A remount or StrictMode's replay builds
      // the next view in this host now, and a lookup by id (focus-comment's #comment) must find only that one: focusing
      // the retiring copy dropped focus to the body when it went (R3-comments-D3).
      editor.dom.remove();
      editor.dom.removeEventListener("attach-files", input);
      editor.dom.removeEventListener("late-media", late);
      editor.dom.removeEventListener(FOCUS_AT_EVENT, focusAt);
      const left = editor.state.doc;
      void uploads.idle().then(() => {
        if (!editor.state.doc.eq(left) && !lateMediaDiscarded(latest.current.scope, mountedAt)) {
          const detail = {
              before: fromEditorDocument(left),
              after: fromEditorDocument(editor.state.doc),
            },
            scope = latest.current.scope,
            live = scope
              ? [...document.querySelectorAll<HTMLElement>("[data-scope]")].find(
                  (node) => node.dataset.scope === scope && node !== editor.dom,
                )
              : undefined;
          if (live) live.dispatchEvent(new CustomEvent("late-media", { detail }));
          else if (scope)
            latest.current.onLateMedia?.((current) => mergeLateMedia(current, detail));
          else {
            latest.current.onChange?.(detail.after);
            latest.current.onBlur?.(detail.after);
          }
        }
        uploads.dispose();
        editor.destroy();
        if (view.current === editor) view.current = null;
      });
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- The editor mounts once with initial props.
  }, []);
  useEffect(() => {
    for (const media of mediaViews.current) media.updateContext();
  }, [props.issueKey, props.attachments]);
  // The text "Create issue from selection" started from; the composer's create swaps it for a reference to the new issue.
  const fromSelection = useRef<{ id: string; from: number; to: number; text: string } | null>(null);
  useCommand("issue-from-selection", ({ id, key }) => {
    const pending = fromSelection.current,
      editor = view.current;
    if (!editor || pending?.id !== id) return;
    fromSelection.current = null;
    const tr = referenceSelection(editor.state, pending, jiraIssueURL(key));
    if (tr) {
      const fragment = editor.state.doc.slice(pending.from, pending.to).content;
      const content = fromEditorDocument(richSchema.nodes.doc!.create(null, fragment)).content ?? [];
      rememberSelectionCreate(key, props.issueKey!, jiraIssueURL(key), content);
      editor.dispatch(tr);
      latest.current.onBlur?.(fromEditorDocument(editor.state.doc));
    }
    return true;
  });
  const run = (command: Command) => {
    const editor = view.current;
    if (editor) {
      command(editor.state, editor.dispatch, editor);
      editor.focus();
    }
  };
  const marked = (name: string) => {
    const state = view.current?.state;
    if (state && name === "link") return linkRanges(state).length > 0;
    if (!state) return false;
    const { empty, from, to, $from } = state.selection;
    // A selection starting at the marked text: $from.marks() would read the marks before it (R2-D7).
    return empty
      ? (state.storedMarks ?? $from.marks()).some((m) => m.type.name === name)
      : state.doc.rangeHasMark(from, to, richSchema.marks[name]!);
  };
  const changeBlock = (type: string, attributes: Record<string, unknown> = {}) =>
    run(setBlock(type, attributes));
  const list = (name: "bulletList" | "orderedList" | "taskList") => run(setList(name));
  useHotkey(
    "Escape",
    (event) => {
      if (event.target instanceof Element && event.target.closest("[data-media-interactive]"))
        return;
      event.preventDefault();
      event.stopPropagation();
      const editor = view.current;
      const dismiss = editor && caretMenus.find(([active]) => active(editor.state))?.[1];
      if (editor && dismiss) editor.dispatch(dismiss(editor.state));
      else if (latest.current.onCancel) latest.current.onCancel();
      else view.current?.dom.blur();
    },
    {
      target: host,
      capture: true,
      ignoreInputs: false,
      preventDefault: false,
      stopPropagation: false,
      enabled:
        (!!presentation.inline && presentation.variant !== "composer") ||
        !!props.onCancel ||
        presentation.variant === "comment",
    },
  );
  const editorKeydown = useRef<((event: KeyboardEvent) => void) | null>(null);
  editorKeydown.current = (event) => {
    if (event.defaultPrevented || event.isComposing || (!event.metaKey && !event.ctrlKey && !event.altKey)) return;
    const binding = editorChords.find(({ chord }) => matchesKeyboardEvent(event, chord));
    if (!binding || (binding.id === "save" && !latest.current.onSave)) return;
    // The paste keys stay the browser's; the paste plugin reads which one it was.
    if (binding.id.startsWith("paste-")) return;
    if (event.target instanceof Element && event.target.closest("[data-media-interactive]"))
      return;
    // An open caret menu takes ⌥↑/⌥↓ to jump between its groups, as Linear's suggestion menus do.
    const editor = view.current;
    if (binding.id.startsWith("move-") && editor && caretMenus.some(([active]) => active(editor.state))) return;
    // ⌘K turns selected text (or the link at the caret) into a link; at a bare caret it is the app's ⌘K, which opens the
    // command menu, as in Linear (its editor `link` binding only acts on a selection).
    if (binding.id === "link" && editor && editor.state.selection.empty && !linkRanges(editor.state).length) return;
    event.preventDefault();
    event.stopPropagation();
    const id = binding.id;
    if (["strong", "em", "underline", "strike", "code"].includes(id))
      run(toggleMark(richSchema.marks[id]!));
    else if (id === "link") setLinkOpen(true);
    else if (id.startsWith("heading-")) {
      const level = Number(id.split("-")[1]);
      changeBlock(level ? "heading" : "paragraph", level ? { level } : {});
    } else if (id === "quote") run(toggleQuote);
    else if (id === "bullet" || id === "ordered" || id === "checklist")
      list(id === "bullet" ? "bulletList" : id === "ordered" ? "orderedList" : "taskList");
    else if (id === "code-block") changeBlock("codeBlock");
    else if (id === "expand") run(toggleExpand);
    else if (id === "divider") run(insertDivider);
    else if (id === "issue-from-selection") {
      if (subject === "description" && selectedText.trim()) createFromSelection();
    } else if (id === "move-up" || id === "move-down") run(moveBlock(id === "move-up" ? -1 : 1));
    else if (id === "table-move-up" || id === "table-move-down") run(moveRow(id === "table-move-up" ? "up" : "down"));
    else if (id === "table-move-left" || id === "table-move-right") run(moveColumn(id === "table-move-left" ? "left" : "right"));
    else if (id === "undo") run(undo);
    else if (id === "redo") run(redo);
    else if (id === "save") {
      // ⌘↵ in a checklist item ticks it; anywhere else it saves.
      const editor = view.current;
      if (!editor || !toggleTask(editor.state, editor.dispatch)) save();
    }
    else if (id === "attach") attach();
  };
  useEffect(() => {
    const target = host.current;
    if (!target) return;
    const keydown = (event: KeyboardEvent) => editorKeydown.current?.(event);
    target.addEventListener("keydown", keydown, true);
    return () => target.removeEventListener("keydown", keydown, true);
  }, []);
  // Linear's Insert media… picks images, video and audio; Attach files… any file.
  const attach = (accept = "") => {
    if (fileInput.current) {
      fileInput.current.accept = accept;
      fileInput.current.click();
      return;
    }
    const scope = host.current?.closest('[role="dialog"]') ?? document.querySelector("main");
    scope?.querySelector<HTMLInputElement>('input[type="file"]')?.click();
  };
  // Linear's "Create issue from selection": the selected text starts a new issue related to this one.
  const selectedText =
    !!props.issueKey && view.current && !view.current.state.selection.empty
      ? view.current.state.doc.textBetween(view.current.state.selection.from, view.current.state.selection.to, "\n")
      : "";
  const createFromSelection = () => {
    const key = latest.current.issueKey!,
      issue = get().issues.get(key),
      { from, to } = view.current!.state.selection;
    fromSelection.current = { id: crypto.randomUUID(), from, to, text: selectedText };
    beginCreate({
      ...issueFromText(selectedText),
      fromSelection: fromSelection.current.id,
      ...(issue ? { related: { key, kind: "related" as const }, project: issue.project } : {}),
    });
  };
  const focused = view.current?.hasFocus() ? view.current.state : null;
  const mention = focused && activeMention(focused),
    slash = focused && activeSlash(focused),
    emoji = focused && activeEmoji(focused),
    linkPaste = focused && activeLinkPaste(focused);
  const caretAnchor = (from: number, dismiss: (state: EditorState) => Transaction) => ({
    at: () => view.current!.coordsAtPos(from),
    editor: view.current!.dom,
    keys: mentionKeys,
    dismiss: () => view.current?.dispatch(dismiss(view.current.state)),
  });
  const doc = view.current?.state.doc;
  const empty = useMemo(() => {
    if (!doc) return true;
    const value = fromEditorDocument(doc);
    return !adfToText(value).trim() && !documentHasMedia(value);
  }, [doc]);
  const $from = view.current?.state.selection.$from,
    block = $from?.parent.type.name;
  const level =
    block === "heading" ? Number($from!.parent.attrs.level) : block === "paragraph" ? 0 : -1;
  const within = (name: string) =>
    !!$from &&
    Array.from({ length: $from.depth }, (_, d) => $from.node(d + 1)).some(
      (n) => n.type.name === name,
    );
  // Comment composers name their own toolbar and undo, not the description's.
  const subject =
    presentation.variant === "comment" || /comment/i.test(props.label ?? "") ? "comment" : "description";
  const selection = view.current?.state.selection;
  // A selected link shows its link editor in place of the formatting toolbar, as Linear's does.
  const linkShown =
    !!view.current && (linkOpen || (view.current.hasFocus() && linkSelected(view.current.state)));
  // Above the selection; below it when the editor has too little room above, so it never covers the title or header. Either way both edges stay inside the viewport (a long selection can start above and end below it).
  const selecting =
    !!presentation.selectionToolbar &&
    (!!view.current?.hasFocus() || !!toolbarMenu) &&
    !!selection &&
    !selection.empty &&
    !(selection instanceof NodeSelection) &&
    !linkShown;
  const floating = usePlacement(
    toolbar,
    view.current?.dom,
    (area, node) => {
      const editor = view.current!,
        { from, to } = editor.state.selection;
      return floatingPlacement(
        editor.coordsAtPos(from),
        editor.coordsAtPos(to),
        area!,
        { width: node.offsetWidth, height: node.offsetHeight },
        { width: innerWidth, height: innerHeight },
      );
    },
    selecting && `${selection!.from} ${selection!.to}`,
  );
  // One toolbar menu open at a time; closing it hands focus back to the text, as Linear's does.
  const toolbarMenuProps = (label: "Text style" | "List" | "Show more") => ({
    label,
    open: toolbarMenu === label,
    onOpenChange: (open: boolean) => {
      setToolbarMenu(open ? label : null);
      if (!open) view.current?.focus();
    },
  });
  const moreButton = useRef<HTMLButtonElement>(null);
  const more = (label: string, icon: EditorGlyph, action: () => void, extra: { shortcut?: ReturnType<typeof editorKey>; pressed?: boolean; disabled?: boolean } = {}) => ({
    name: label,
    image: <EditorIcon name={icon} />,
    shortcut: extra.shortcut,
    selected: extra.pressed,
    disabledReason: extra.disabled ? "Not available here" : undefined,
    run: action,
  });
  const moreEntries = [
    more("Strikethrough", "strike", () => run(toggleMark(richSchema.marks.strike!)), { shortcut: editorKey("strike"), pressed: marked("strike") }),
    more("Underline", "underline", () => run(toggleMark(richSchema.marks.underline!)), { shortcut: editorKey("underline"), pressed: marked("underline") }),
    more("Quote", "quote", () => run(toggleQuote), { shortcut: editorKey("quote"), pressed: within("blockquote"), disabled: block === "heading" }),
    more("Collapse", "collapse", () => run(toggleExpand), { shortcut: editorKey("expand"), pressed: within("expand") }),
    more("Code block", "code-block", () => changeBlock("codeBlock"), { shortcut: editorKey("code-block"), pressed: block === "codeBlock", disabled: block === "heading" }),
  ];
  const formatting = (!presentation.selectionToolbar || selecting) && (
    <Toolbar
      ref={toolbar}
      label={`${subject === "comment" ? "Comment" : "Description"} formatting`}
      style={floating}
      className={`z-10 items-center gap-1 rounded-lg border-[0.5px] border-line-2 bg-[var(--menu)] p-1 shadow-[var(--menu-shadow)] ${selecting ? "ui-hide-scrollbars fixed flex flex-nowrap overflow-x-auto" : "absolute right-0 bottom-full mb-1 hidden max-w-full flex-nowrap overflow-x-auto group-focus-within/editor:flex"}`}
      // A press anywhere on the bar leaves focus and the selection in the text; an open menu's presses (a portal) are its own.
      onMouseDown={(e) => {
        if (e.currentTarget.contains(e.target as Node)) e.preventDefault();
      }}
    >
      {/* Linear's order (LB): text style, list, marks, link, then an overflow (Show more) and the selection actions. */}
      <ToolbarDropdown
        {...toolbarMenuProps("Text style")}
        show="icon"
        current={level >= 0 ? `heading-${level}` : undefined}
        disabled={within("listItem") || within("taskList")}
        options={[0, 1, 2, 3, 4].map((n) => ({
          id: `heading-${n}`,
          name: n ? `Heading ${n}` : "Regular text",
          icon: (n ? `h${n}` : "text") as EditorGlyph,
          run: () => changeBlock(n ? "heading" : "paragraph", n ? { level: n } : {}),
        }))}
      />
      <ToolbarDropdown
        {...toolbarMenuProps("List")}
        show="icon"
        current={within("taskList") ? "checklist" : within("orderedList") ? "ordered" : within("bulletList") ? "bullet" : undefined}
        disabled={block === "heading"}
        options={[
          { id: "bullet", name: "List", icon: "list", run: () => list("bulletList") },
          { id: "ordered", name: "Numbered list", icon: "numbered-list", run: () => list("orderedList") },
          { id: "checklist", name: "Checklist", icon: "checklist", run: () => list("taskList") },
        ]}
      />
      {(
        [
          ["strong", "Bold", "bold"],
          ["em", "Italic", "italic"],
        ] as const
      ).map(([name, label, icon]) => (
        <ToolbarButton
          key={name}
          aria-label={label}
          tooltip={label}
          shortcut={editorKey(name)}
          aria-pressed={marked(name)}
          onClick={() => run(toggleMark(richSchema.marks[name]!))}
          className={TOOLBAR_ICON}
        >
          <EditorIcon name={icon} />
        </ToolbarButton>
      ))}
      <ToolbarButton
        aria-label="Inline code"
        tooltip="Inline code"
        shortcut={editorKey("code")}
        aria-pressed={marked("code")}
        onClick={() => run(toggleMark(richSchema.marks.code!))}
        className={TOOLBAR_ICON}
      >
        <EditorIcon name="inline-code" />
      </ToolbarButton>
      <ToolbarButton
        aria-label="Insert link"
        tooltip="Link"
        shortcut={editorKey("link")}
        aria-pressed={marked("link")}
        onClick={() => setLinkOpen(!linkOpen)}
        className={TOOLBAR_ICON}
      >
        <EditorIcon name="link" />
      </ToolbarButton>
      <ToolbarButton
        ref={moreButton}
        aria-label="Show more"
        tooltip="Show more"
        aria-haspopup="menu"
        aria-expanded={toolbarMenu === "Show more"}
        onClick={() => toolbarMenuProps("Show more").onOpenChange(toolbarMenu !== "Show more")}
        className={TOOLBAR_ICON}
      >
        <Icon name="dots" />
      </ToolbarButton>
      {toolbarMenu === "Show more" && (
        <ActionMenu
          label="Show more"
          anchor={moreButton.current}
          highlight="first"
          close={() => toolbarMenuProps("Show more").onOpenChange(false)}
          entries={moreEntries}
        />
      )}
      {subject === "description" && selectedText.trim() && (
        <ToolbarButton
          aria-label="Create issue from selection"
          tooltip="Create issue from selection"
          shortcut={editorKey("issue-from-selection")}
          onClick={createFromSelection}
        >
          Create issue
        </ToolbarButton>
      )}
    </Toolbar>
  );
  const preloadPeople = () =>
    void searchPeople("", props.mentionIssue ?? props.issueKey).catch(() => {});
  return (
    <EditorFrame
      presentation={props.presentation}
      expanded={props.expanded}
      // The first @ lists people at once: Jira is asked when the editor is approached, not on the @ (R2-comments-D6).
      onPointerEnter={props.onSave ? preloadPeople : undefined}
      onFocusCapture={preloadPeople}
    >
      {props.onFiles && (
        <input
          ref={fileInput}
          type="file"
          multiple
          className="hidden"
          aria-label={`Attach files to ${props.label ?? "description"}`}
          onChange={(event) => {
            upload.current?.enqueue([...(event.currentTarget.files ?? [])]);
            event.currentTarget.value = "";
          }}
        />
      )}
      {presentation.variant !== "comment" && formatting}
      {linkShown && (
        <LinkPopover
          key={`${selection!.from} ${selection!.to}`}
          view={view.current!}
          focus={linkOpen}
          edit={() => setLinkOpen(true)}
          close={(refocus) => {
            setLinkOpen(false);
            const editor = view.current;
            if (!refocus || !editor) return;
            editor.dispatch(editor.state.tr.setSelection(Selection.near(editor.state.selection.$to)));
            editor.focus();
          }}
        />
      )}
      <EditorArea ref={frame} placeholder={empty && props.placeholder}>
        <div ref={host} />
        <DocumentLinkCards root={host} />
        {view.current && <TableControls view={view.current} frame={frame} />}
      </EditorArea>
      {slash && (
        <CaretMenu
          {...caretAnchor(slash.from, dismissSlash)}
          label="Insert block"
          width={240}
          query={slash.query}
          empty={null}
          items={matchingSlashCommands(slash.query, view.current!.state)
            .filter((item) => item.command || props.onFiles)
            .map((item) => ({
              id: item.id,
              label: item.label,
              icon: <EditorIcon name={item.icon} />,
              shortcut: editorKey(item.id),
              pick: () => {
                const editor = view.current!;
                editor.dispatch(editor.state.tr.delete(slash.from, slash.to));
                if (item.command) run(item.command);
                else attach(item.id === "media" ? "image/*,video/*,audio/*" : "");
              },
            }))}
        />
      )}
      {emoji && (
        <EmojiMenu
          {...caretAnchor(emoji.from, dismissEmoji)}
          query={emoji.query}
          pick={(item) => {
            const editor = view.current!;
            editor.dispatch(insertEmoji(editor.state, emoji, item));
            editor.focus();
          }}
        />
      )}
      {linkPaste && (
        <CaretMenu
          {...caretAnchor(linkPaste.to, dismissLinkPaste)}
          // Linear's width for this menu isn't in the bundle we have; the slash menu's 240.
          width={240}
          label="Pasted link"
          query={linkPaste.href}
          empty={null}
          items={linkPasteActions(linkPaste, view.current!).map((item) => ({
            ...item,
            icon: <Icon name={item.id === "keep" ? "link" : "expand"} />,
          }))}
        />
      )}
      {mention && (
        <MentionMenu
          {...caretAnchor(mention.from, dismissMention)}
          query={mention.query}
          issueKey={props.mentionIssue ?? props.issueKey}
          pickIssue={(issue) => {
            const editor = view.current!;
            editor.dispatch(insertIssueReference(editor.state, mention, jiraIssueURL(issue.key)));
            editor.focus();
          }}
          pick={(person) => {
            const editor = view.current!;
            editor.dispatch(insertMention(editor.state, mention, person));
            editor.focus();
          }}
        />
      )}
      {uploadNotice && (
        <Text as="p" role="status" variant="mini" color="muted">
          {uploadNotice}
        </Text>
      )}
      <EditorActions
        props={props}
        presentation={props.presentation}
        formatting={formatting}
        attach={() => fileInput.current?.click()}
        save={() => save()}
        busy={uploadBusy}
        empty={empty}
      />
    </EditorFrame>
  );
}
