import { memo, useState } from "react";
import { ActionMenu, type ActionEntry } from "../../components/action-menu";
import { Avatar } from "../../components/avatar";
import { IconButton } from "../../components/button";
import { FilterBar, FilterBlock, valueIcons, type OpenedBy } from "../../components/filter-block";
import { Icon, LabelDot, PriorityIcon, StatusIcon, TypeDot } from "../../components/icons";
import { MenuSurface } from "../../components/menu-surface";
import { FilterIcon } from "../filters/filter-icons";
import { FilterOperatorMenu } from "../filters/filter-operator-menu";
import { plural } from "../filters/property-filter";
import { useStore } from "../../state/store";
import { compareText } from "@lira/shared/compare";
import { epicName, epicOf } from "@lira/shared/epics";
import { peopleOf } from "@lira/shared/people";
import { equalOperators } from "@lira/shared/view-model";
import { SEARCH_FILTER_FIELDS, type SearchFilter } from "@lira/shared/issue-search-query";
import { toggleSearchValue } from "./issue-search";

export const SearchFilterBar = memo(function SearchFilterBar({
  filters,
  setFilters,
}: {
  filters: SearchFilter[];
  setFilters: (update: (filters: SearchFilter[]) => SearchFilter[]) => void;
}) {
  const issues = useStore((s) => s.issues),
    boards = useStore((s) => s.boards);
  const options = useStore((s) => s.options);
  const people = new Map([...options.users, ...peopleOf(issues.values())].map((person) => [person.id, person]));
  const lookup = (key: string) => issues.get(key);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [edit, setEdit] = useState<{
    field: SearchFilter["field"];
    segment: "operator" | "value";
    anchor: HTMLElement;
    openedBy: OpenedBy;
  } | null>(null);
  const choices = (field: SearchFilter["field"]): [value: string, label: string][] => {
    if (field === "board") return boards.map((b) => [String(b.id), b.name]);
    if (field === "assignee")
      return [...people.values()].sort((a, b) => compareText(a.name, b.name)).map(({ id, name }) => [id, name]);
    if (field === "epic") {
      const keys = new Set<string>();
      for (const issue of issues.values()) {
        const key = epicOf(issue, lookup);
        if (key) keys.add(key);
      }
      return [...keys].map((key): [string, string] => [key, epicName(key, lookup)]).sort((a, b) => compareText(a[1], b[1]));
    }
    const names =
      field === "status"
        ? boards.flatMap((b) => b.columns.flatMap((c) => c.statuses.map((st) => st.name)))
        : [...issues.values()].flatMap((issue) => {
            if (field === "labels") return issue.labels;
            const value = field === "type" ? issue.type : issue.priority;
            return value ? [value] : [];
          });
    if (field === "type") names.push(...Object.values(options.types ?? {}).flatMap((types) => types.map(({ name }) => name)));
    return [...new Set(names)].sort(compareText).map((name) => [name, name]);
  };
  const label = (field: SearchFilter["field"], value: string) => {
    if (field === "board") return boards.find((board) => String(board.id) === value)?.name ?? value;
    if (field === "assignee") return people.get(value)?.name ?? value;
    if (field === "epic") return epicName(value, lookup);
    return value;
  };
  // A value's icon in its block (Linear's imageForValues), as the board's filter choices draw them; spaces have none.
  const icon = (field: SearchFilter["field"], value: string) => {
    if (field === "assignee") return <Avatar user={people.get(value) ?? null} size={14} />;
    if (field === "epic") return <Icon name="layers" size={14} />;
    if (field === "type") return <TypeDot type={value} />;
    if (field === "labels") return <LabelDot name={value} />;
    if (field === "priority") return <PriorityIcon name={value} />;
    if (field !== "status") return undefined;
    const status = boards.flatMap((b) => b.columns.flatMap((c) => c.statuses)).find((st) => st.name === value);
    return status && <StatusIcon status={status} />;
  };
  const toggle = (field: SearchFilter["field"], value: string) => setFilters((current) => toggleSearchValue(current, field, value));
  const entries: ActionEntry[] = SEARCH_FILTER_FIELDS.map(([field, name]) => ({
    name,
    image: field === "epic" ? <Icon name="layers" /> : field === "type" ? <Icon name="board" /> : <FilterIcon name={name} />,
    children: choices(field).map(([value, text]) => ({
      name: text,
      image: icon(field, value),
      selected: !!filters.find((f) => f.field === field)?.values.includes(value),
      run: () => toggle(field, value),
    })),
  }));
  const filterButton = (
    <IconButton label="Filter" variant="muted" size="small" aria-expanded={!!anchor} onClick={(e) => setAnchor(e.currentTarget)}>
      <Icon name="filter" />
    </IconButton>
  );
  const nameOf = (field: SearchFilter["field"]) => SEARCH_FILTER_FIELDS.find(([f]) => f === field)?.[1] ?? field;
  const change = (field: SearchFilter["field"], patch: Partial<SearchFilter>) =>
    setFilters((current) => current.map((f) => (f.field === field ? { ...f, ...patch } : f)));
  const editing = edit && filters.find((f) => f.field === edit.field);
  return (
    <>
      {filters.length ? (
        // The board's FilterBar, its blocks and "+" (Linear's searchResult panel); no Clear or Save.
        <FilterBar label="Search filters" className="mx-0 mb-1.5">
          <FilterBar.Blocks>
            {filters.map(({ field, values, op = "is" }) => {
              const name = nameOf(field);
              const open = edit?.field === field ? edit.segment : null;
              const labels = values.map((v) => label(field, v));
              return (
                <FilterBlock key={field} onRemove={() => setFilters((current) => current.filter((f) => f.field !== field))}>
                  <FilterBlock.Field>{name}</FilterBlock.Field>
                  <FilterBlock.Operator
                    label={`${name} operator`}
                    expanded={open === "operator"}
                    onOpen={(anchor, by) => setEdit({ field, segment: "operator", anchor, openedBy: by })}
                  >
                    {equalOperators(values.length).find(([o]) => o === op)![1]}
                  </FilterBlock.Operator>
                  <FilterBlock.Value
                    label={`${name} value`}
                    expanded={open === "value"}
                    title={values.length > 1 ? labels.join(", ") : undefined}
                    icons={valueIcons(
                      values.map((v) => icon(field, v)),
                      field === "priority" ? "single" : "each",
                    )}
                    onOpen={(anchor, by) => setEdit({ field, segment: "value", anchor, openedBy: by })}
                  >
                    {values.length > 1 ? `${values.length} ${plural(name.toLowerCase())}` : labels[0]}
                  </FilterBlock.Value>
                  <FilterBlock.Remove label={`Remove ${name} filter`} />
                </FilterBlock>
              );
            })}
            <IconButton
              label="Add another filter"
              variant="borderless"
              size="small"
              className="ui-filter-add"
              aria-expanded={!!anchor}
              onClick={(e) => setAnchor(e.currentTarget)}
            >
              <Icon name="plus" />
            </IconButton>
          </FilterBar.Blocks>
        </FilterBar>
      ) : (
        <div className="mb-1.5 flex items-center">{filterButton}</div>
      )}
      {anchor && <ActionMenu label="Filter" anchor={anchor} entries={entries} close={() => setAnchor(null)} />}
      {edit?.segment === "value" && editing && (
        <ActionMenu
          label={nameOf(edit.field)}
          anchor={edit.anchor}
          placeholder={nameOf(edit.field)}
          entries={entries.find((e) => e.name === nameOf(edit.field))?.children ?? []}
          close={() => setEdit(null)}
        />
      )}
      {edit?.segment === "operator" && editing && (
        <MenuSurface label={`${nameOf(edit.field)} operator`} anchor={edit.anchor} fit width={248} close={() => setEdit(null)}>
          <FilterOperatorMenu
            name={nameOf(edit.field)}
            current={editing.op ?? "is"}
            operators={equalOperators(editing.values.length)}
            openedBy={edit.openedBy}
            pick={(op) => {
              change(edit.field, { op });
              setEdit(null);
            }}
          />
        </MenuSurface>
      )}
    </>
  );
});
