import { type Issue, type User } from "@lira/shared/issue-model";
/* oxlint-disable react/immutability -- Session callbacks and mutable imperative models are intentionally owned outside React state. */
/* oxlint-disable react/refs -- Imperative editor/menu snapshots use refs and explicitly trigger renders when their visible state changes. */
import { FavoriteButton } from "../features/navigation/favorite-button";
import { DocumentBreadcrumbs, PageHeader } from "../features/navigation/breadcrumbs";
import { createContext, use, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ColorSwatch, Group, ToggleButton } from "react-aria-components";
import { Debouncer } from "@tanstack/pacer";
import { Icon } from "../components/icons";
import { Menu } from "../components/menu";
import { MenuSurface } from "../components/menu-surface";
import { Button, IconButton } from "../components/button";
import { ConfirmDialog, Dialog } from "../components/dialog";
import { DocumentIllustration, NotFoundMessage } from "../components/not-found";
import { AutoResizingTextArea, NO_AUTOFILL } from "../components/field";
import { Tabs } from "../components/tabs";
import { Text } from "../components/text";
import { DocumentBodyEditor } from "../features/editor/rich-editor-loader";
import { COMPOSER_TITLE, focusEditorAt, titleKeyDown } from "../features/editor/title-flow";
import { Adf } from "../features/editor/adf";
import { adfToMarkdown, copyDocument } from "../features/issue/issue-copy";
import { COPY_FAILED, showNotification } from "../state/app-notifications";
import { normalizeDocument, type AdfDocument } from "@lira/shared/document";
import { get, ME, set, useStore, usePeople } from "../state/store";
import { firstKey } from "../state/browser-outbox";
import { actions, keepIssueFiles, uploadIssueFile } from "../state/issue-actions";
import { flushLocalChanges } from "../state/local-database";
import { readStored } from "../lib/browser-storage";
import { navigate } from "../features/navigation/app-navigation";
import { toggleFavorite } from "../features/navigation/favorites";
import type { DocumentRevision, IssueResource } from "@lira/shared/issue-resource";
import { documentURL } from "../features/issue/issue-resources";
import { ActionMenu, type ActionEntry } from "../components/action-menu";
import { useCommand } from "../features/navigation/commands";
import { hotkeyOf } from "../features/navigation/shortcuts";
import { emojiOptions } from "../features/comments/reactions";
import { DOCUMENT_ICON_COLOR, DOCUMENT_ICONS, DocumentGlyph } from "../features/issue/document-glyph";
import { ReminderMenu, reminderSubmenu } from "../features/reminders/reminders";
/** The icon-picker cells: no primitive yet (see the note at each). */
const BUTTON = "rounded px-2 py-1.5 text-[13px] text-fg-2 hover:bg-(--control-tertiary-hover)";
type Draft = { title: string; body: AdfDocument };
/** The `/issue/KEY-1/document/<id>` route: the open issue's document. */
export function DocumentScreen() {
  const open = useStore((s) => (s.panel && s.selected ? s.issues.get(s.selected) : undefined));
  const id = useStore((s) => s.document);
  return open && id ? <IssueDocument key={firstKey(open.key)} issue={open} id={id} /> : null;
}
export function IssueDocument({ issue, id }: { issue: Issue; id: string }) {
  useEffect(
    () => () => {
      requestAnimationFrame(() => {
        const target =
          [...document.querySelectorAll<HTMLElement>("[data-resource-id]")].find(
            (node) => node.dataset.resourceId === id,
          ) ?? document.getElementById("issue-options");
        target?.focus();
      });
    },
    [id],
  );
  const resource = issue.resources?.find((r) => r.id === id && r.kind === "document");
  return resource ? (
    <DocumentEditor key={id} issue={issue} resource={resource} />
  ) : (
    // Linear's Document 404 (\`P9\` → \`N9\` with \`ubi.Document\`): its title, the default message and the page illustration.
    <NotFoundMessage title="Document not found" image={<DocumentIllustration />} />
  );
}
interface DocumentContextValue {
  state: { draft: Draft; revision: number };
  actions: {
    update: (patch: Partial<Draft>) => void;
    endSession: () => void;
    /** Merges media that finished uploading after the body was saved into Jira's current body. */
    mergeLateMedia: (merge: (current: unknown) => AdfDocument) => void;
    /** Saves the draft, copies the stored document and opens the copy if this one is still open. */
    duplicate: () => Promise<void>;
  };
  meta: { issue: Issue; resource: IssueResource };
}
const DocumentContext = createContext<DocumentContextValue | null>(null);
function useDocument() {
  const session = use(DocumentContext);
  if (!session) throw new Error("Document components require DocumentProvider");
  return session;
}

function DocumentProvider({
  issue,
  resource,
  children,
}: {
  issue: Issue;
  resource: IssueResource;
  children: ReactNode;
}) {
  const draftKey = `lira:resource-draft:${get().namespace}:${issue.key}:${resource.id}`;
  const read = (): Draft =>
    readStored(
      draftKey,
      (raw) => {
        const value = raw as { title?: unknown; body?: unknown } | null;
        return value && typeof value.title === "string"
          ? { title: value.title, body: normalizeDocument(value.body) }
          : { title: resource.title, body: normalizeDocument(resource.body) };
      },
      { title: resource.title, body: normalizeDocument(resource.body) },
    );
  const [draft, setDraft] = useState(read),
    pending = useRef(draft),
    session = useRef(crypto.randomUUID()),
    [revision, setRevision] = useState(0);
  // Saves 600ms after the last keystroke; `latest` lets the debouncer call this render's flush.
  const latest = useRef(() => {}),
    [saveSoon] = useState(() => new Debouncer(() => latest.current(), { wait: 600 }));
  const stored = JSON.stringify({ title: resource.title, body: normalizeDocument(resource.body) }),
    saved = useRef(stored),
    observed = useRef(stored);
  const flush = () => {
    saveSoon.cancel();
    const value = pending.current,
      signature = JSON.stringify(value);
    saved.current = signature;
    actions.editResource(issue.key, resource.id, value, session.current);
    void flushLocalChanges().then(() => {
      if (
        get().storage.status === "saved" &&
        saved.current === signature &&
        JSON.stringify(pending.current) === signature
      )
        try {
          localStorage.removeItem(draftKey);
        } catch {}
    });
  };
  const update = (patch: Partial<Draft>) => {
    const next = { ...pending.current, ...patch };
    pending.current = next;
    setDraft(next);
    try {
      localStorage.setItem(draftKey, JSON.stringify(next));
    } catch {
      set({ perf: "Could not retain this document draft across reloads" });
    }
    saveSoon.maybeExecute();
  };
  latest.current = flush;
  const endSession = () => {
    flush();
    session.current = crypto.randomUUID();
  };
  const storedResource = () =>
    get()
      .issues.get(issue.key)
      ?.resources?.find((r) => r.id === resource.id);
  const mergeLateMedia = (merge: (current: unknown) => AdfDocument) => {
    const current = storedResource();
    if (current) actions.editResource(issue.key, resource.id, { body: merge(current.body) });
    void flushLocalChanges();
  };
  const duplicate = async () => {
    endSession();
    const current = storedResource();
    if (!current) return;
    const id = crypto.randomUUID();
    actions.resource(issue.key, {
      ...structuredClone(current),
      id,
      title: `${pending.current.title || "New document"} (copy)`,
      updated: new Date().toISOString(),
      history: [],
    });
    await flushLocalChanges();
    if (get().document === resource.id) navigate({ document: id });
  };
  // Every path flushes through `latest`, so a flush on unmount or page hide uses the current issue key and draft.
  useEffect(() => {
    const flushLatest = () => latest.current();
    flushLatest();
    window.addEventListener("pagehide", flushLatest);
    return () => {
      flushLatest();
      window.removeEventListener("pagehide", flushLatest);
    };
  }, []);
  useEffect(() => {
    if (stored === observed.current) return;
    observed.current = stored;
    if (stored === saved.current) return;
    saveSoon.cancel();
    const next: Draft = JSON.parse(stored);
    pending.current = next;
    saved.current = stored;
    setDraft(next);
    setRevision((n) => n + 1);
    try {
      localStorage.setItem(draftKey, JSON.stringify(next));
    } catch {}
  }, [stored, draftKey, saveSoon]);
  return (
    <DocumentContext
      value={{
        state: { draft, revision },
        actions: { update, endSession, mergeLateMedia, duplicate },
        meta: { issue, resource },
      }}
    >
      {children}
    </DocumentContext>
  );
}

function DocumentEditor({ issue, resource }: { issue: Issue; resource: IssueResource }) {
  return (
    <DocumentProvider issue={issue} resource={resource}>
      <DocumentContent />
    </DocumentProvider>
  );
}

function DocumentContent() {
  const { meta: { issue, resource } } = useDocument();
  return (
    <div className="flex min-w-0 flex-1 flex-col" data-document={resource.id} data-trip="document-link">
      <DocumentHeader />
      <div data-scroll-restoration-id="document-body" className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[854px] px-6 py-16 text-[15px]">
          <DocumentIcon resource={resource} issue={issue} />
          {resource.showAuthors && (
            <Text as="p" variant="mini" color="muted" className="mb-2" data-document-author>
              {resource.editedBy?.name ?? resource.owner?.name ?? ME.name}
            </Text>
          )}
          <DocumentTitle />
          <DocumentBody />
        </div>
      </div>
    </div>
  );
}

function DocumentTitle() {
  const { state: { draft }, actions: { update, endSession } } = useDocument();
  return (
    <div className="document-title mb-6">
      <AutoResizingTextArea
        appearance="heading"
        rows={1}
        autoFocus={!draft.title}
        aria-label="Document title"
        placeholder="New document"
        value={draft.title}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            event.currentTarget.blur();
            return;
          }
          titleKeyDown(COMPOSER_TITLE, (at) => focusEditorAt(document.getElementById("resource-document"), at))(event);
        }}
        onChange={(event) => update({ title: event.target.value.replace(/[\r\n]+/g, " ") })}
        onBlur={endSession}
      />
    </div>
  );
}

function DocumentBody() {
  const {
    state: { draft, revision },
    actions: { update, endSession, mergeLateMedia },
    meta: { issue, resource },
  } = useDocument();
  return (
    <DocumentBodyEditor
      key={revision}
      id="resource-document"
      scope={`${issue.key}:document:${resource.id}`}
      onLateMedia={mergeLateMedia}
      initial={draft.body}
      label="Document content"
      placeholder="Write something…"
      previousInput={{
        element: () => document.querySelector<HTMLElement>('[aria-label="Document title"]'),
        arrows: COMPOSER_TITLE.arrows,
      }}
      issueKey={issue.key}
      attachments={issue.attachments}
      onFiles={keepIssueFiles}
      onUpload={(file, picked) => uploadIssueFile(issue.key, file, picked)}
      onChange={(body) => update({ body })}
      onBlur={endSession}
    />
  );
}

function DocumentHeader() {
  const {
    state: { draft },
    actions: { endSession: flush, duplicate },
    meta: { issue, resource },
  } = useDocument();
  const favorite = useStore((s) => s.favorites.includes(`document:${resource.id}`));
  const [deleting, setDeleting] = useState(false),
    [options, setOptions] = useState<HTMLElement | null>(null),
    [metadata, setMetadata] = useState<HTMLElement | null>(null),
    [people, setPeople] = useState<{ anchor: HTMLElement; kind: "owner" | "subscribers" } | null>(
      null,
    ),
    [history, setHistory] = useState(false),
    [reminding, setReminding] = useState<"presets" | "custom" | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const restoreHeaderFocus = () =>
    requestAnimationFrame(() =>
      root.current?.querySelector<HTMLButtonElement>('[aria-label="Document options"]')?.focus(),
    );
  const title = draft.title || "New document",
    url = documentURL(issue, resource.id);
  const markdown = () => `# ${draft.title || "New document"}\n\n${adfToMarkdown(draft.body)}`;
  const copy = async (kind: "url" | "title" | "link" | "markdown") => {
    try {
      await copyDocument(kind, { title, url, markdown });
      set({
        perf: `Copied document ${kind === "markdown" ? "content as Markdown" : kind === "link" ? "title as link" : kind}`,
      });
    } catch {
      showNotification(COPY_FAILED);
    }
  };
  const latestCopy = useRef(copy);
  latestCopy.current = copy; // shortcuts copy the live draft title and body
  const rename = () =>
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('[aria-label="Document title"]');
      input?.focus();
      input?.select();
    });
  const download = () => {
    const blob = new Blob([markdown()], { type: "text/markdown;charset=utf-8" }),
      href = URL.createObjectURL(blob),
      a = document.createElement("a");
    a.href = href;
    a.download = `${title.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "-")}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  };
  const remind = (at: string) => actions.remind(issue.key, at, resource.id);
  const entries: ActionEntry[] = [
    { name: "Duplicate", icon: "copy", run: () => void duplicate() },
    { name: "Rename…", icon: "pencil", shortcut: hotkeyOf("document-rename"), run: rename },
    {
      name: favorite ? "Remove from favorites" : "Favorite",
      icon: favorite ? "starred" : "star",
      divider: true,
      shortcut: hotkeyOf("document-favorite"),
      run: () => toggleFavorite(`document:${resource.id}`),
    },
    {
      name: "Copy",
      icon: "copy",
      children: [
        { name: "Copy URL", icon: "link", shortcut: hotkeyOf("document-copy-url"), run: () => void copy("url") },
        { name: "Copy title", icon: "copy", shortcut: hotkeyOf("document-copy-title"), run: () => void copy("title") },
        { name: "Copy title as link", icon: "link", shortcut: hotkeyOf("document-copy-link"), run: () => void copy("link") },
        {
          name: "Copy content as Markdown",
          icon: "file",
          shortcut: hotkeyOf("document-copy-markdown"),
          run: () => void copy("markdown"),
        },
      ],
    },
    {
      name: "Download",
      icon: "download",
      children: [
        { name: "Download as markdown", icon: "file", run: download },
        { name: "Download as PDF", icon: "download", run: () => window.print() },
      ],
    },
    {
      name: "Remind me",
      icon: "clock",
      shortcut: hotkeyOf("document-remind"),
      ...reminderSubmenu(remind, () => setReminding("custom")),
    },
    {
      name: resource.showAuthors ? "Hide author names" : "Show author names",
      icon: "user",
      divider: true,
      shortcut: hotkeyOf("document-authors"),
      run: () =>
        actions.documentProperties(issue.key, resource.id, { showAuthors: !resource.showAuthors }),
    },
    {
      name: "Show document history",
      icon: "undo",
      run: () => {
        flush();
        setHistory(true);
      },
    },
    { name: "Delete", icon: "trash", run: () => setDeleting(true) },
  ];
  useCommand("document-action", (name) => {
    if (!root.current?.closest("[data-document]")) return;
    if (name === "rename") rename();
    if (name === "remind") setReminding("presets");
    if (name === "favorite") toggleFavorite(`document:${resource.id}`);
    if (name === "authors")
      actions.documentProperties(issue.key, resource.id, { showAuthors: !resource.showAuthors });
    if (name.startsWith("copy-"))
      void latestCopy.current(
        (
          {
            "copy-url": "url",
            "copy-title": "title",
            "copy-link": "link",
            "copy-markdown": "markdown",
          } as const
        )[name as "copy-url"],
      );
    if (name === "subscribers") setPeople({ anchor: root.current!, kind: "subscribers" });
    return true;
  });
  return (
    <>
      <PageHeader ref={root} className="document-header gap-1 text-[13px] text-fg-3">
        <DocumentBreadcrumbs issue={issue} title={title} />
        <FavoriteButton id={`document:${resource.id}`} noun="document" />
        <IconButton
          label="Document options"
          aria-haspopup="dialog"
          aria-expanded={!!options}
          onClick={(e) => {
            flush();
            setOptions(e.currentTarget);
          }}
        >
          <Icon name="dots" />
        </IconButton>
        <span className="min-w-0 flex-1" />
        <Button
          variant="borderless"
          size="medium"
          icon={<Icon name="display" />}
          aria-label={`Document display options and metadata; Edited ${new Date(resource.updated).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`}
          aria-expanded={!!metadata}
          title={`Edited by ${resource.editedBy?.name ?? resource.owner?.name ?? ME.name} at ${new Date(resource.updated).toLocaleString()}`}
          onClick={(e) => setMetadata(e.currentTarget)}
        >
          <span className="hidden sm:inline">
            Edited{" "}
            {new Date(resource.updated).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
            })}
          </span>
        </Button>
        <IconButton label="Copy document URL" shortcut={hotkeyOf("document-copy-url")} onClick={() => void copy("url")}>
          <Icon name="link" />
        </IconButton>
        <IconButton
          label="Change document subscribers"
          shortcut={hotkeyOf("document-subscribers")}
          aria-expanded={people?.kind === "subscribers"}
          onClick={(e) => setPeople({ anchor: e.currentTarget, kind: "subscribers" })}
        >
          <Icon name="bell" />
        </IconButton>
      </PageHeader>
      {options && (
        <ActionMenu
          anchor={options}
          entries={entries}
          label="Document options"
          close={() => setOptions(null)}
        />
      )}
      {reminding && (
        <ReminderMenu
          anchor={root.current?.querySelector<HTMLElement>('[aria-label="Document options"]')}
          startCustom={reminding === "custom"}
          onPick={remind}
          close={() => setReminding(null)}
        />
      )}
      {metadata && (
        <MenuSurface
          label="Document display options and metadata"
          anchor={metadata}
          close={() => setMetadata(null)}
          width={320}
        >
          <label className="flex items-center gap-2 p-2">
            <input
              type="checkbox"
              checked={!!resource.showAuthors}
              onChange={(e) =>
                actions.documentProperties(issue.key, resource.id, {
                  showAuthors: e.target.checked,
                })
              }
            />
            Show author names
          </label>
          <Text as="p" variant="mini" color="muted" className="px-2 pt-3">
            Owned by
          </Text>
          <Button
            variant="borderless"
            size="medium"
            aria-label={`Owned by: ${resource.owner?.name ?? ME.name}. Change document owner`}
            className="w-full justify-start"
            onClick={(e) => {
              setMetadata(null);
              setPeople({ anchor: root.current ?? e.currentTarget, kind: "owner" });
            }}
          >
            {resource.owner?.name ?? ME.name}
          </Button>
          <Text as="p" variant="mini" color="muted" className="p-2">
            Last edit by {resource.editedBy?.name ?? resource.owner?.name ?? ME.name}
            <br />
            <time dateTime={resource.updated}>{new Date(resource.updated).toLocaleString()}</time>
          </Text>
          <Button
            variant="borderless"
            size="medium"
            className="w-full justify-start"
            onClick={() => {
              flush();
              setMetadata(null);
              setHistory(true);
            }}
          >
            Show document history
          </Button>
        </MenuSurface>
      )}
      {people && (
        <DocumentPeople
          issue={issue}
          resource={resource}
          kind={people.kind}
          anchor={people.anchor}
          close={() => {
            setPeople(null);
            restoreHeaderFocus();
          }}
        />
      )}
      {history && (
        <DocumentHistory
          issue={issue}
          resource={resource}
          close={() => {
            setHistory(false);
            restoreHeaderFocus();
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete "${title}"?`}
          description="The document is removed from this issue. You can undo this."
          confirmLabel="Delete"
          onConfirm={() => {
            setDeleting(false);
            flush();
            actions.removeResource(issue.key, resource.id);
            navigate({ document: null });
          }}
          close={() => setDeleting(false)}
        />
      )}
    </>
  );
}

function DocumentPeople({
  issue,
  resource,
  kind,
  anchor,
  close,
}: {
  issue: Issue;
  resource: IssueResource;
  kind: "owner" | "subscribers";
  anchor: HTMLElement;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const users = usePeople([...(resource.subscribers ?? []), ...(resource.owner ? [resource.owner] : [])]);
  const owner = resource.owner?.id ?? ME.id;
  // Owner picks one and closes; subscribers toggle and stay open. Both keep a named checkbox per person.
  const pick = (user: User, checked: boolean) => {
    if (kind === "owner") {
      actions.documentProperties(issue.key, resource.id, { owner: user });
      close();
    } else
      actions.documentProperties(issue.key, resource.id, {
        subscribers: checked
          ? resource.subscribers?.filter((u) => u.id !== user.id)
          : [...(resource.subscribers ?? []), user],
      });
  };
  return (
    <MenuSurface
      label={kind === "owner" ? "Change document owner" : "Change document subscribers"}
      anchor={anchor}
      close={close}
      fit
    >
      <Menu search={query} onSearchChange={setQuery}>
        <Menu.Input
          autoFocus
          placeholder={kind === "owner" ? "Change owner…" : "Change subscribers…"}
          aria-label={kind === "owner" ? "Find document owner" : "Find document subscribers"}
        />
        <Menu.List>
          <Menu.Empty>No people found</Menu.Empty>
          {users.map((user) => {
            const checked =
              kind === "owner"
                ? owner === user.id
                : !!resource.subscribers?.some((u) => u.id === user.id);
            return (
              <Menu.Item
                key={user.id}
                value={user.name}
                checkbox={checked}
                checkboxLabel={user.name}
                onCheckboxClick={() => pick(user, checked)}
                onSelect={() => pick(user, checked)}
              >
                {user.name}
              </Menu.Item>
            );
          })}
        </Menu.List>
      </Menu>
    </MenuSurface>
  );
}

// Linear's named icon palette (measured on the synthetic document, 2026-11-08); its icon art is Linear's own, so ours keeps the app icon set.
const iconColors = [
  ["Grey", "#bec2c8"],
  ["Dark Grey", "#95a2b3"],
  ["Purple", "#5e6ad2"],
  ["Teal", "#26b5ce"],
  ["Green", "#4cb782"],
  ["Yellow", "#f0bf00"],
  ["Orange", "#f2994a"],
  ["Pink", "#f7c8c1"],
  ["Red", "#eb5757"],
] as const;
function DocumentIcon({ resource, issue }: { resource: IssueResource; issue: Issue }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null),
    [tab, setTab] = useState<"icons" | "emojis">("icons"),
    [query, setQuery] = useState("");
  const color = resource.icon?.color ?? DOCUMENT_ICON_COLOR;
  const paint = (next: string) =>
    actions.documentProperties(issue.key, resource.id, {
      icon: { name: resource.icon?.name ?? "file", color: next },
    });
  const choose = (name: string) => {
    actions.documentProperties(issue.key, resource.id, { icon: { name, color } });
    setAnchor(null);
  };
  return (
    <>
      {/* An 18px glyph in a 24px box: IconButton's small size draws icons at 14px. */}
      <button
        aria-label="Document icon"
        className="mx-1 mt-1.5 mb-3 grid size-6 place-items-center rounded hover:bg-(--control-tertiary-hover)"
        style={{ color }}
        onClick={(e) => setAnchor(e.currentTarget)}
      >
        <DocumentGlyph resource={resource} size={18} />
      </button>
      {anchor && (
        <MenuSurface
          label="Choose document icon"
          anchor={anchor}
          close={() => setAnchor(null)}
          width={320}
        >
          {/* Linear's icon picker list: `activateOnFocus:!0`, looping (startup-root, the `icon`/`emoji` triggers). */}
          <Tabs
            value={tab}
            activation="automatic"
            onValueChange={(value) => {
              setTab(value as typeof tab);
              setQuery("");
            }}
          >
            <Tabs.List aria-label="Icon type" className="mb-2">
              <Tabs.Tab value="icons">Icons</Tabs.Tab>
              <Tabs.Tab value="emojis">Emojis</Tabs.Tab>
            </Tabs.List>
          </Tabs>
          {/* A menu's search row (borderless, underlined), not a form field; Menu.Input needs a Menu around it. */}
          <input
            {...NO_AUTOFILL}
            autoFocus
            aria-label="Search document icons"
            placeholder="Search icons…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-9 w-full border-b border-line-2 bg-transparent px-3 text-[13px] outline-none placeholder:text-fg-3"
          />
          {tab === "icons" && (
            // Linear's icon picker colours (`t_`): one tabbable button per colour, each with its name as a tooltip.
            <Group className="my-2 flex gap-2" aria-label="Icon color">
              {iconColors.map(([label, color]) => (
                <ToggleButton
                  key={color}
                  aria-label={label}
                  isSelected={resource.icon?.color === color}
                  onChange={() => paint(color)}
                  className="size-5 rounded-full border border-transparent aria-pressed:border-fg"
                  render={(dom) => <button {...(dom as ComponentProps<"button">)} title={label} />}
                >
                  <ColorSwatch color={color} className="size-full rounded-full" />
                </ToggleButton>
              ))}
              <input
                type="color"
                aria-label="Set custom color"
                value={color}
                className="size-5 cursor-default rounded-full border-0 bg-transparent p-0"
                onChange={(event) => paint(event.target.value)}
              />
            </Group>
          )}
          {/* Picker cells: a 20px icon or a 24px emoji fills the cell, which no Button size draws. */}
          <div className="grid grid-cols-5 gap-1">
            {tab === "icons"
              ? DOCUMENT_ICONS
                  .filter((name) => name.includes(query.toLowerCase()))
                  .map((name) => (
                    <button
                      key={name}
                      aria-label={`Use ${name} icon`}
                      className={`${BUTTON} grid h-10 place-items-center`}
                      onClick={() => choose(name)}
                    >
                      <Icon name={name} size={20} />
                    </button>
                  ))
              : emojiOptions
                  .filter(
                    (option) =>
                      !query ||
                      option.emoji.includes(query) ||
                      option.name.includes(query.toLowerCase()),
                  )
                  .map(({ emoji }) => (
                    <button
                      key={emoji}
                      aria-label={`Use ${emoji} emoji`}
                      className={`${BUTTON} text-[24px]`}
                      onClick={() => choose(`emoji:${emoji}`)}
                    >
                      {emoji}
                    </button>
                  ))}
          </div>
        </MenuSurface>
      )}
    </>
  );
}

function DocumentHistory({
  issue,
  resource,
  close,
}: {
  issue: Issue;
  resource: IssueResource;
  close: () => void;
}) {
  const current: DocumentRevision = {
    title: resource.title,
    body: normalizeDocument(resource.body),
    at: resource.updated,
    author: resource.editedBy ?? resource.owner ?? ME,
  };
  const versions = [current, ...[...(resource.history ?? [])].reverse()],
    [selected, setSelected] = useState(0),
    version = versions[selected] ?? current;
  return (
    <Dialog label={`History for ${resource.title || "New document"}`} close={close} width={1100}>
      <Dialog.Header>
        <Dialog.Title className="min-w-0 flex-1 truncate">
          History for {resource.title || "New document"}
        </Dialog.Title>
        <Dialog.Close label="Close document history" />
      </Dialog.Header>
      <Dialog.Body className="document-history-grid grid min-h-64 grid-cols-[minmax(0,1fr)_240px] gap-4">
        <div className="min-w-0">
          <h3 className="mb-4 text-[24px] font-semibold">{version.title || "New document"}</h3>
          <div aria-label="Document version content" className="rich-content">
            <Adf node={version.body} issueKey={issue.key} attachments={issue.attachments} />
          </div>
          <div className="mt-6 flex items-center justify-between gap-3">
            <Text variant="mini" color="muted">
              <time dateTime={version.at}>{new Date(version.at).toLocaleString()}</time>
            </Text>
            <Button
              variant="secondary"
              size="medium"
              disabled={selected === 0}
              aria-label={
                selected === 0
                  ? "This is the current version, you cannot restore it"
                  : "Restore this document version"
              }
              onClick={() => {
                actions.editResource(
                  issue.key,
                  resource.id,
                  { title: version.title, body: version.body },
                  undefined,
                  true,
                );
                close();
              }}
            >
              Restore
            </Button>
          </div>
        </div>
        <div className="space-y-1 border-l border-line-2 pl-3" aria-label="Document versions">
          {/* Two-line version rows (time, then author): Button is a single 28px line. */}
          {versions.map((version, index) => (
            <button
              key={`${version.at}:${index}`}
              aria-pressed={index === selected}
              className={`${BUTTON} w-full text-left aria-pressed:bg-selected`}
              onClick={() => setSelected(index)}
            >
              <time dateTime={version.at}>{new Date(version.at).toLocaleString()}</time>
              {index === 0 && (
                <Text variant="micro" color="muted" className="ml-2">
                  Current
                </Text>
              )}
              <Text variant="mini" color="muted" className="block">
                {version.author.name}
              </Text>
            </button>
          ))}
        </div>
      </Dialog.Body>
    </Dialog>
  );
}
