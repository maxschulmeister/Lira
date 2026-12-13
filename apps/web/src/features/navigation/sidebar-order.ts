import { readStored } from "../../lib/browser-storage";
import { useStoredState } from "../../state/stored-state";
import { useStore, type State } from "../../state/store";
import { moveGroup } from "@lira/shared/view-model";

type Section = "spaces" | "views";
type SidebarItem = { id: string | number };

const orderKey = (namespace: string, section: Section) => `lira:sidebar-order:v1:${namespace}:${section}`;
const parseOrder = (raw: unknown): string[] => Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];

export function sidebarOrder<T extends SidebarItem>(items: T[], order: string[]): T[] {
  const remaining = new Map(items.map(item => [String(item.id), item]));
  const sorted: T[] = [];
  for (const id of order) {
    const item = remaining.get(id);
    if (item) {
      sorted.push(item);
      remaining.delete(id);
    }
  }
  return [...sorted, ...remaining.values()];
}

export function spaceAtSlot(state: Pick<State, "namespace" | "boards">, index: number) {
  return sidebarOrder(state.boards, readStored(orderKey(state.namespace, "spaces"), parseOrder, []))[index];
}

export function useSidebarOrder<T extends SidebarItem>(section: Section, items: T[]) {
  const namespace = useStore(s => s.namespace);
  const [order, save] = useStoredState(orderKey(namespace, section), parseOrder, []);
  const sorted = sidebarOrder(items, order);
  const ids = sorted.map(item => String(item.id));
  return { sorted, ids, onMove: (id: string, target: string) => save(moveGroup(ids, id, target)) };
}
