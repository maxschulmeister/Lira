import { effectiveSettings, get, set, useStore } from "../../state/store";
import { rememberViewDetails, savedViewsKey } from "../../state/browser-preferences";
import { migrateLegacyViews, type SavedView, type ViewDraft } from "@localboard/shared/saved-view-model";
import { fetchApi } from "../../lib/profile";
export const useActiveView = () =>
  useStore((s) => s.savedViews.find((v) => v.id === s.activeViewId) ?? null);
export const activeView = () =>
  get().savedViews.find((v) => v.id === get().activeViewId) ?? null;
export const useOverlayFilters = () => useStore((s) => s.overlayFilters);
export const useSavedViews = () => useStore((s) => s.savedViews);
export const useEffectiveMine = () => useStore((s) => s.mine);

export async function createSavedView(draft: ViewDraft): Promise<string> {
  const view = await savedViewData.create(draft, (created) => {
    if (created.kind === "custom") rememberViewDetails(created.id, true);
    set({ savedViews: [...get().savedViews.filter((v) => v.id !== created.id), created] });
  });
  return view.id;
}
export async function saveViewDraft(draft: ViewDraft): Promise<string> {
  return draft.id ? savedViewData.update(draft.id, draft) : createSavedView(draft);
}
export const viewError = (e: unknown) =>
  set({ perf: e instanceof Error ? e.message : "Could not save view" });
export const savedViewData = savedViewClient(
  { read: () => get().savedViews, write: (savedViews) => set({ savedViews }) },
  savedViewsKey,
  {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
  },
  fetchApi,
);

export function createViewDraft(
  kind: SavedView["kind"] = "custom",
  board = get().board,
): ViewDraft {
  const p = effectiveSettings(board);
  return structuredClone({
    board,
    kind,
    name: "",
    description: "",
    icon: "custom-view", // Linear's new-view default (#CustomView)
    color: "gray",
    filters: p.filters,
    // Linear: a new custom view starts as a list with its details open; a tab keeps the board's layout.
    display: kind === "custom" ? { ...p.display, layout: "list" } : p.display,
    hidden: p.hidden,
    collapsed: p.collapsed,
    order: p.order,
  });
}
export function editViewDraft(id: string): ViewDraft {
  const v = get().savedViews.find((v) => v.id === id);
  if (!v) throw new Error("View not found");
  const { createdAt: _created, updatedAt: _updated, ...draft } = structuredClone(v);
  return draft;
}
export function duplicateViewDraft(id: string): ViewDraft {
  const { id: _id, ...draft } = editViewDraft(id);
  return { ...draft, name: "", description: "", sourceId: id };
}

type ViewState = {
  read: () => SavedView[];
  write: (views: SavedView[]) => void;
};

export function savedViewClient(
  state: ViewState,
  legacyKey: () => string,
  storage: Pick<Storage, "getItem" | "setItem">,
  request: (input: string, init?: RequestInit) => Promise<Response>,
) {
  async function viewRequest<T>(path = "", method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await request(`/api/views${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(signal ? { signal } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok)
      throw new Error(
        `Could not ${method === "GET" ? "load" : "save"} views (${response.status})`,
      );
    return response.status === 204 ? (undefined as T) : response.json();
  }
  async function loadFromBoot(bootViews: SavedView[], signal?: AbortSignal) {
    const key = legacyKey();
    const marker = `${key}:imported`;
    if (storage.getItem(marker) !== "1") {
      const legacy = migrateLegacyViews(storage.getItem(key));
      if (legacy.length) return load(true, signal);
      try { storage.setItem(marker, "1"); } catch {}
    }
    return bootViews;
  }
  async function load(migrate = false, signal?: AbortSignal) {
    if (migrate) {
      const key = legacyKey();
      const marker = `${key}:imported`;
      if (storage.getItem(marker) !== "1") {
        try {
          const legacy = migrateLegacyViews(storage.getItem(key));
          // Nothing saved in this browser before the server kept views: there is nothing to import, so starting needs no write.
          if (legacy.length) await viewRequest("/import", "POST", legacy, signal);
          // Retain the old source as a backup; never overwrite it with server state.
          storage.setItem(marker, "1");
        } catch (error) {
          // A failed import is retried on the next start; it must not keep the app from loading the views the server has.
          console.warn(error);
        }
      }
    }
    return viewRequest<SavedView[]>("", "GET", undefined, signal);
  }
  type Pending = { confirmed: SavedView; patches: Partial<ViewDraft>[]; tail: Promise<unknown> };
  const updates = new Map<string, Pending>();
  const mutations = new Set<Promise<unknown>>();
  let writeVersion = 0, readVersion = 0, appliedRead = 0;
  function write<T>(run: () => Promise<T>) {
    writeVersion++;
    const mutation = run();
    mutations.add(mutation);
    return mutation.finally(() => {
      writeVersion++;
      mutations.delete(mutation);
    });
  }
  function publish(pending: Pending) {
    const { confirmed, patches } = pending;
    const view = patches.reduce<SavedView>((base, patch) => ({ ...base, ...patch, id: base.id }), confirmed);
    state.write(state.read().map((v) => v.id === view.id ? view : v));
  }
  function update(id: string, patch: Partial<ViewDraft>) {
    return write(async () => {
      const current = state.read().find((v) => v.id === id);
      if (!current) throw new Error("View not found");
      let pending = updates.get(id);
      if (!pending) {
        pending = { confirmed: current, patches: [], tail: Promise.resolve() };
        updates.set(id, pending);
      }
      pending.patches.push(patch);
      publish(pending);
      const entry = pending;
      const request = entry.tail.then(async () => {
        try {
          entry.confirmed = await viewRequest<SavedView>(`/${encodeURIComponent(id)}`, "PUT", patch);
        } finally {
          entry.patches.shift();
          publish(entry);
          if (!entry.patches.length) updates.delete(id);
        }
      });
      entry.tail = request.catch(() => {});
      await request;
      return id;
    });
  }
  async function refresh(apply = state.write): Promise<SavedView[] | undefined> {
    while (mutations.size) await Promise.allSettled(mutations);
    const at = writeVersion, read = ++readVersion;
    const views = await load();
    if (at !== writeVersion || read < appliedRead) return;
    appliedRead = read;
    apply(views);
    return views;
  }
  function create(draft: ViewDraft, apply: (view: SavedView) => void = () => {}) {
    const { sourceId: _source, ...definition } = draft;
    return write(async () => {
      const view = await viewRequest<SavedView>("", "POST", definition);
      apply(view);
      return view;
    });
  }
  function remove(id: string, apply: () => void) {
    return write(async () => {
      await updates.get(id)?.tail;
      await viewRequest(`/${encodeURIComponent(id)}`, "DELETE");
      apply();
    });
  }
  return { load, loadFromBoot, refresh, create, update, remove };
}
