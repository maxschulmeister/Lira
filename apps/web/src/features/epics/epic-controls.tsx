import { useRef, useState } from "react";
import { ActionMenu, type ActionEntry } from "../../components/action-menu";
import { Button, IconButton } from "../../components/button";
import { DisplayProperties, SelectRow, ViewOptions } from "../../components/display-options";
import { FilterBar, FilterBlock } from "../../components/filter-block";
import { Icon, type IconName } from "../../components/icons";
import { ui } from "../navigation/app-navigation";
import { useCommand } from "../navigation/commands";
import { useStore } from "../../state/store";
import {
  CLOSED_EPICS,
  EPIC_GROUPINGS,
  EPIC_ORDERINGS,
  EPIC_PROPERTIES,
  optionKey,
  type EpicDisplay,
} from "./epic-display";
import { EPIC_FILTER_FIELDS, epicFilterChoices, type EpicFilter, type EpicRow } from "./epic-rows";

const LAYOUTS = [
  { value: "list", label: "List", icon: <Icon name="list" /> },
  { value: "board", label: "Board", icon: <Icon name="board" /> },
] as const;

const closeDisplay = () => ui.send({ type: "toolbar.close" });

export function EpicDisplayButton({ display, onChange }: { display: EpicDisplay; onChange: (display: EpicDisplay) => void }) {
  const open = useStore((s) => s.toolbar === "display");
  const trigger = useRef<HTMLButtonElement>(null);
  const patch = (change: Partial<EpicDisplay>) => onChange({ ...display, ...change });
  return (
    <>
      <IconButton
        ref={trigger}
        label="Display options"
        tooltip="Display options"
        aria-expanded={open}
        variant="secondary"
        onClick={() => ui.send({ type: "toolbar.toggle", toolbar: "display" })}
      >
        <Icon name="display" />
      </IconButton>
      {open && (
        <ViewOptions.Popover label="Display options" trigger={trigger} close={closeDisplay}>
          <ViewOptions.Content>
            <ViewOptions.LayoutTabs value={display.layout} layouts={LAYOUTS} onValueChange={(layout) => patch({ layout })} />
            <SelectRow
              label="Grouping"
              value={display.grouping}
              options={EPIC_GROUPINGS}
              onChange={(value) => patch({ grouping: optionKey(EPIC_GROUPINGS, value) ?? display.grouping })}
            />
            <SelectRow
              label="Ordering"
              value={display.ordering}
              options={EPIC_ORDERINGS}
              onChange={(value) => patch({ ordering: optionKey(EPIC_ORDERINGS, value) ?? display.ordering })}
            >
              <ViewOptions.SmallIconButton
                label="Reverse epic order"
                tooltip={display.descending ? "Descending" : "Ascending"}
                aria-pressed={display.descending}
                onClick={() => patch({ descending: !display.descending })}
              >
                <Icon name={display.descending ? "sort-asc" : "sort-desc"} />
              </ViewOptions.SmallIconButton>
            </SelectRow>
            <SelectRow
              label="Show closed epics"
              value={display.closed}
              options={CLOSED_EPICS}
              onChange={(value) => patch({ closed: optionKey(CLOSED_EPICS, value) ?? display.closed })}
            />
          </ViewOptions.Content>
          <ViewOptions.Content>
            <DisplayProperties properties={EPIC_PROPERTIES} shown={display.properties} onChange={(properties) => patch({ properties })} />
          </ViewOptions.Content>
        </ViewOptions.Popover>
      )}
    </>
  );
}

const FIELD_ICONS: Record<EpicFilter["field"], IconName> = {
  status: "status",
  priority: "priority",
  lead: "user",
  space: "layers",
  labels: "label",
  milestone: "milestone",
  due: "calendar",
};

type FilterMenu =
  | { kind: "add"; anchor: HTMLElement }
  | { kind: "operator" | "value"; anchor: HTMLElement; field: EpicFilter["field"] };

export function EpicFilters({
  rows,
  filters,
  onChange,
}: {
  rows: readonly EpicRow[];
  filters: readonly EpicFilter[];
  onChange: (filters: EpicFilter[]) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<FilterMenu | null>(null);
  const close = () => setMenu(null);
  useCommand("epics-filter", () => {
    if (!trigger.current) return;
    setMenu({ kind: "add", anchor: trigger.current });
    return true;
  });
  const update = (filter: EpicFilter) =>
    onChange(filters.some((f) => f.field === filter.field)
      ? filters.map((f) => f.field === filter.field ? filter : f)
      : [...filters, filter]);
  const valueEntries = (field: EpicFilter["field"]): ActionEntry[] => {
    const current = filters.find((filter) => filter.field === field);
    const choices = epicFilterChoices(rows, field);
    return choices.map(({ value, label }) => ({
      name: label,
      selected: current?.value === value,
      run: () => update({ field, value, label, operator: current?.operator ?? "is" }),
    }));
  };

  const active = menu && menu.kind !== "add" ? filters.find((filter) => filter.field === menu.field) : undefined;
  const fieldName = EPIC_FILTER_FIELDS.find(([key]) => key === active?.field)?.[1];
  let entries: ActionEntry[] = [];
  if (menu?.kind === "add") {
    entries = EPIC_FILTER_FIELDS.map(([field, name]) => {
      const children = valueEntries(field);
      return children.length
        ? { name, icon: FIELD_ICONS[field], children }
        : { name, icon: FIELD_ICONS[field], disabledReason: "No values in this view" };
    });
  } else if (active) {
    const operators = ["is", "is not"] as const;
    entries = menu?.kind === "operator"
      ? operators.map((operator) => ({ name: operator, selected: operator === active.operator, run: () => update({ ...active, operator }) }))
      : valueEntries(active.field);
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label="Temporary filters">
      <IconButton
        ref={trigger}
        label="Add filter"
        tooltip="Filter"
        shortcut="F"
        aria-expanded={menu?.kind === "add"}
        variant="muted"
        onClick={(event) => setMenu({ kind: "add", anchor: event.currentTarget })}
      >
        <Icon name="filter" />
      </IconButton>
      {filters.length > 0 && (
        <FilterBar.Blocks>
          {filters.map((filter) => {
            const label = EPIC_FILTER_FIELDS.find(([field]) => field === filter.field)?.[1] ?? filter.field;
            const remove = () => onChange(filters.filter((f) => f.field !== filter.field));
            return (
              <FilterBlock key={filter.field} onRemove={remove}>
                <FilterBlock.Field>{label}</FilterBlock.Field>
                <FilterBlock.Operator
                  label={`${label} operator`}
                  expanded={menu?.kind === "operator" && menu.field === filter.field}
                  onOpen={(anchor) => setMenu({ kind: "operator", anchor, field: filter.field })}
                >
                  {filter.operator}
                </FilterBlock.Operator>
                <FilterBlock.Value
                  label={`${label} value: ${filter.label}`}
                  expanded={menu?.kind === "value" && menu.field === filter.field}
                  onOpen={(anchor) => setMenu({ kind: "value", anchor, field: filter.field })}
                >
                  {filter.label}
                </FilterBlock.Value>
                <FilterBlock.Remove label={`Remove ${label.toLowerCase()} filter`} />
              </FilterBlock>
            );
          })}
          <Button variant="borderless" size="small" onClick={() => onChange([])}>Clear</Button>
        </FilterBar.Blocks>
      )}
      {menu && (
        <ActionMenu
          label={menu.kind === "add" ? "Add filter" : `${fieldName} ${menu.kind}`}
          placeholder={menu.kind === "add" ? "Add Filter…" : undefined}
          anchor={menu.anchor}
          entries={entries}
          close={close}
        />
      )}
    </div>
  );
}
