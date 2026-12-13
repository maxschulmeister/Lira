import { COPY_FAILED, showNotification } from "../../state/app-notifications";
import {
  Suspense,
  cloneElement,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type JSX,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "../../components/icons";
import { ActionMenu, type ActionEntry } from "../../components/action-menu";
import { Button } from "../../components/button";
import { ConfirmDialog } from "../../components/dialog";
import { Toast } from "../../components/toast";
import { toasts } from "../../components/toast-queue";
import { loadable } from "../../lib/loadable";
import { lazyLoadable } from "../../lib/lazy-loadable";

const LazyViewIconPicker = lazyLoadable(
  loadable("view-icon-picker", () => import("./view-icon-picker")),
  (m) => m.ViewIconPicker,
);
import { get, useStore, ME } from "../../state/store";
import { beginViewEditor, discardViewEditor, openSavedView, setViewDraft, placeURL, deleteSavedView } from "../navigation/app-navigation";
import { editViewDraft, duplicateViewDraft, saveViewDraft } from "./saved-views";
import { toggleFavorite } from "../navigation/favorites";
import type { SavedView, ViewDraft } from "@localboard/shared/saved-view-model";
import { defaultPreferences, selectIssues } from "@localboard/shared/view-model";
import { filterValueName, viewPlaceholder, issuesCSV } from "./view-editor-model";
import { NO_AUTOFILL } from "../../components/field";
import { useFilterCatalog } from "../filters/property-filter";
import { copyText } from "../../lib/clipboard";
import { loadSearchText } from "../../state/server-data";

export function openViewEditor(draft: ViewDraft): void {
  beginViewEditor(draft);
}
function DraftIcon({ icon }: { icon: string }) {
  return /[^\x00-\x7F]/.test(icon) ? <span>{icon}</span> : <Icon name={icon as IconName} size={16} />;
}
/** Linear's "View created" toast: check + title, the view's icon and name, then Open view; 8s like Linear's. */
function createdToast({ id, name, icon, color }: { id: string; name: string; icon: string; color: string }) {
  toasts.show(
    <Toast role="status" data-toast>
      <Toast.Title>
        <Toast.Check />
        View created
      </Toast.Title>
      <Toast.Close />
      <Toast.Subject>
        <span style={{ color: color === "gray" ? "var(--view-gray)" : color }}>
          <DraftIcon icon={icon} />
        </span>
        <span>{name}</span>
      </Toast.Subject>
      <Toast.Actions>
        <Toast.Action onClick={() => openSavedView(id)}>Open view</Toast.Action>
      </Toast.Actions>
    </Toast>,
    { id: "view-created", duration: 8000 },
  );
}
export function ViewEditorPage() {
  const draft = useStore((s) => s.editorDraft);
  return draft && <Editor key={draft.id ?? "new"} draft={draft} />;
}
function Editor({ draft }: { draft: ViewDraft }) {
  const [picker, setPicker] = useState<HTMLElement | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const patch = (change: Partial<ViewDraft>) =>
    setViewDraft({ ...draft, ...change });
  const board = useStore((s) => s.boards.find((b) => b.id === draft.board)),
    issues = useStore((s) => s.issues),
    catalog = useFilterCatalog();
  const placeholder = viewPlaceholder(draft.filters, filterValueName(board, issues, catalog));
  // Linear's name field takes focus while it is empty (CustomViewForm: `autoFocus: !e.value`). After the commit rather than
  // in it: opened from a menu (Save → Create new view…), the closing popover still holds the page modal when React applies
  // `autoFocus`, and the field never got focus.
  const nameField = useRef<HTMLInputElement>(null),
    [focusName] = useState(() => !draft.name);
  useEffect(() => {
    if (focusName) nameField.current?.focus();
  }, [focusName]);
  return (
    <form
      className="view-editor"
      aria-label={draft.id ? "Edit view" : "Create view"}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          const name = draft.name.trim() || placeholder;
          const id = await saveViewDraft({ ...draft, name });
          openSavedView(id);
          if (!draft.id) createdToast({ id, name, icon: draft.icon, color: draft.color });
        } catch (e) {
          setError(String(e));
          setBusy(false);
        }
      }}
    >
      <div className="view-editor-heading">
        {/* Linear's view icon well: a 4px-radius tinted square, no Button variant matches it. */}
        <button
          type="button"
          aria-label="Choose view icon and color"
          className="view-icon-button"
          style={{
            color: draft.color === "gray" ? "var(--view-gray)" : draft.color,
          }}
          onClick={(e) => setPicker(e.currentTarget)}
        >
          <DraftIcon icon={draft.icon} />
        </button>
        {/* Linear edits the name and description as borderless inline text, not its framed input (`ry`), so TextInput doesn't fit. */}
        <input
          {...NO_AUTOFILL}
          ref={nameField}
          aria-label="View name"
          className="view-name"
          placeholder={placeholder}
          value={draft.name}
          maxLength={200}
          onChange={(e) => patch({ name: e.target.value })}
        />
        <Button variant="borderless" size="small" onClick={discardViewEditor}>
          Cancel
        </Button>
        <Button type="submit" size="small" disabled={busy}>
          {draft.id ? "Save" : "Create view"}
        </Button>
      </div>
      <input
        {...NO_AUTOFILL}
        aria-label="View description"
        className="view-description"
        placeholder="Description (optional)"
        value={draft.description}
        onChange={(e) => patch({ description: e.target.value })}
      />
      {error && <p role="alert">{error}</p>}
      {picker &&
        createPortal(
          <Suspense fallback={null}>
            <LazyViewIconPicker
              anchor={picker}
              icon={draft.icon}
              color={draft.color}
              onIcon={(icon) => {
                patch({ icon });
                setPicker(null);
              }}
              onColor={(color) => patch({ color })}
              close={() => setPicker(null)}
            />
          </Suspense>,
          document.body,
        )}
    </form>
  );
}
async function exportView(view: SavedView) {
  try {
    await loadSearchText();
  } catch {
    showNotification({ text: "Could not load descriptions for the export" });
    return;
  }
  const s = get(),
    board = s.boards.find((b) => b.id === view.board);
  if (!board) return;
  const issues = selectIssues(
    [...s.issues.values()],
    board,
    { ...defaultPreferences(), ...view },
    false,
    "",
    ME.id,
  );
  const url = URL.createObjectURL(
    new Blob([issuesCSV(issues, board, (key) => s.issues.get(key))], { type: "text/csv;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = `${view.name.replace(/[\\/:*?"<>|]/g, "_")} issues.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** Linear's delete confirmation: one question, Cancel and a red Delete, centred over a dimmed page. */
export function ViewDeleteDialog({ view, close }: { view: SavedView; close: () => void }) {
  const [error, setError] = useState("");
  return (
    <ConfirmDialog
      title={`Delete the view "${view.name}"?`}
      description={error ? <span role="alert">{error}</span> : null}
      confirmLabel={view.kind === "tab" ? "Delete view" : "Delete"}
      close={close}
      onConfirm={() => {
        void deleteSavedView(view.id)
          .then(close)
          .catch((e) => setError(String(e)));
      }}
    />
  );
}
type Action = [label: string, icon: IconName, run: () => void];
/** Linear's groups: Edit/Duplicate, then Favorite (right-click only; the header has a star) and Copy link, then Delete. CSV export is only offered for custom views. */
export function viewActions(view: SavedView, favorite: boolean, contextMenu: boolean): Action[][] {
  const link = () =>
    void copyText(placeURL({ to: "view", id: view.id }))
      .then(() => showNotification({ text: "View link copied to clipboard" }))
      .catch(() => showNotification(COPY_FAILED));
  return [
    [
      ["Edit…", "pencil", () => openViewEditor(editViewDraft(view.id))],
      ["Duplicate…", "view", () => openViewEditor(duplicateViewDraft(view.id))],
    ],
    [
      ...(contextMenu
        ? [[favorite ? "Unfavorite" : "Favorite", favorite ? "starred" : "star", () => toggleFavorite(`view:${view.id}`)] as Action]
        : []),
      ["Copy link", "link", link],
      ...(view.kind === "custom" ? [["Export issues as CSV…", "download", () => exportView(view)] as Action] : []),
    ],
  ];
}
/** Where the view's menu is open: under its ⋯ (`anchor`) or at a right-click (`point`); "delete" once Delete was chosen. */
type MenuTarget = { anchor?: HTMLElement; point?: { x: number; y: number } } | "delete" | null;
/** The ⋯ and right-click view menu: Linear builds it as an action menu (groups split by dividers), then the delete confirmation. */
function ViewOptions({
  view,
  target,
  setTarget,
}: {
  view: SavedView;
  target: Exclude<MenuTarget, null>;
  setTarget: (target: MenuTarget) => void;
}) {
  const favorite = useStore((s) => s.favorites.includes(`view:${view.id}`));
  const close = () => setTarget(null);
  if (target === "delete") return createPortal(<ViewDeleteDialog view={view} close={close} />, document.body);
  // The action menu closes before running a row, so Delete's run replaces that close with the confirmation.
  const groups: Action[][] = [
    ...viewActions(view, favorite, !!target.point),
    [["Delete", "trash", () => setTarget("delete")]],
  ];
  const entries = groups.flatMap((group, g) =>
    group.map(([name, icon, run], i): ActionEntry => ({ name, icon, run, divider: g > 0 && i === 0 })),
  );
  return createPortal(
    <ActionMenu
      label="View options"
      anchor={target.anchor}
      // Linear's view ⋯ (bottom-right): right edges flush under the trigger (CORE-19).
      align="end"
      point={target.point}
      entries={entries}
      close={close}
    />,
    document.body,
  );
}
export function ViewMenu({
  view,
  children,
}: {
  view: SavedView;
  children: ReactElement;
}): JSX.Element {
  const [target, setTarget] = useState<MenuTarget>(null);
  return (
    <>
      {cloneElement(
        children as ReactElement<{
          onClick: (e: MouseEvent<HTMLElement>) => void;
          "aria-expanded": boolean;
          "aria-haspopup": "dialog";
        }>,
        {
          "aria-expanded": !!target,
          "aria-haspopup": "dialog",
          onClick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            setTarget({ anchor: e.currentTarget });
          },
        },
      )}
      {target && <ViewOptions view={view} target={target} setTarget={setTarget} />}
    </>
  );
}
export function ViewContextMenu({
  view,
  children,
}: {
  view: SavedView;
  children: ReactNode;
}): JSX.Element {
  const [target, setTarget] = useState<MenuTarget>(null);
  return (
    <div
      className="contents"
      data-menu-open={target ? "" : undefined}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setTarget({ point: { x: e.clientX, y: e.clientY } });
      }}
    >
      {children}
      {target && <ViewOptions view={view} target={target} setTarget={setTarget} />}
    </div>
  );
}
