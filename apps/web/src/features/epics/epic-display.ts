export const EPIC_GROUPINGS = [
  ["none", "No grouping"],
  ["status", "Status"],
  ["priority", "Priority"],
  ["lead", "Lead"],
  ["space", "Space"],
] as const;

export const EPIC_ORDERINGS = [
  ["name", "Name"],
  ["priority", "Priority"],
  ["status", "Status"],
  ["due", "Target date"],
  ["progress", "Progress"],
  ["updated", "Updated"],
] as const;

export const CLOSED_EPICS = [
  ["all", "All"],
  ["none", "None"],
  ["week", "Past week"],
  ["month", "Past month"],
] as const;

export const EPIC_PROPERTIES = [
  ["id", "ID"],
  ["milestone", "Milestones"],
  ["priority", "Priority"],
  ["lead", "Lead"],
  ["due", "Target date"],
  ["status", "Status"],
  ["issues", "Issues"],
] as const;

export type EpicDisplay = {
  layout: "list" | "board";
  grouping: (typeof EPIC_GROUPINGS)[number][0];
  ordering: (typeof EPIC_ORDERINGS)[number][0];
  descending: boolean;
  closed: (typeof CLOSED_EPICS)[number][0];
  properties: (typeof EPIC_PROPERTIES)[number][0][];
};

export const DEFAULT_EPIC_DISPLAY: EpicDisplay = {
  layout: "list",
  grouping: "none",
  ordering: "name",
  descending: false,
  closed: "all",
  properties: EPIC_PROPERTIES.map(([key]) => key),
};

export function optionKey<Key extends string>(options: readonly (readonly [Key, string])[], raw: unknown) {
  return options.find(([key]) => key === raw)?.[0];
}

export function parseEpicDisplay(raw: unknown): EpicDisplay {
  if (!raw || typeof raw !== "object") return DEFAULT_EPIC_DISPLAY;
  const properties = "properties" in raw ? raw.properties : undefined;
  return {
    layout: "layout" in raw && raw.layout === "board" ? "board" : "list",
    grouping: ("grouping" in raw && optionKey(EPIC_GROUPINGS, raw.grouping)) || DEFAULT_EPIC_DISPLAY.grouping,
    ordering: ("ordering" in raw && optionKey(EPIC_ORDERINGS, raw.ordering)) || DEFAULT_EPIC_DISPLAY.ordering,
    descending: "descending" in raw && raw.descending === true,
    closed: ("closed" in raw && optionKey(CLOSED_EPICS, raw.closed)) || DEFAULT_EPIC_DISPLAY.closed,
    properties: Array.isArray(properties)
      ? EPIC_PROPERTIES.map(([key]) => key).filter((key) => properties.includes(key))
      : DEFAULT_EPIC_DISPLAY.properties,
  };
}

export const epicDisplayKey = (namespace: string) => `lira:epics-display:v1:${namespace}`;
