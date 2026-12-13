import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../components/button";
import { EmptyState } from "../components/empty-state";
import { FindField } from "../components/find-field";
import { Icon } from "../components/icons";
import { Text } from "../components/text";
import { EpicCollection } from "../features/epics/epic-collection";
import { EpicDisplayButton, EpicFilters } from "../features/epics/epic-controls";
import { DEFAULT_EPIC_DISPLAY, epicDisplayKey, parseEpicDisplay } from "../features/epics/epic-display";
import { epicRows, groupEpicRows, visibleEpicRows, type EpicFilter } from "../features/epics/epic-rows";
import { shelveLocalDraft } from "../features/issue/composer-local-draft";
import { PageHeader, SidebarToggle } from "../features/navigation/breadcrumbs";
import { focusNode, useCommand } from "../features/navigation/commands";
import { useSurfaceActiveKey } from "../lib/focus-store";
import { useFocusSurface } from "../components/focus-dom";
import { useBoardIssues } from "../state/board-issues";
import { beginCreate } from "../state/issue-actions";
import { useStore } from "../state/store";
import { useStoredState } from "../state/stored-state";
import { projectChoices } from "@lira/shared/board-catalog";
import { isEpic } from "@lira/shared/epics";

export function EpicsScreen() {
  const issues = useStore((s) => s.issues);
  const boards = useStore((s) => s.boards);
  const namespace = useStore((s) => s.namespace);
  const [display, setDisplay] = useStoredState(epicDisplayKey(namespace), parseEpicDisplay, DEFAULT_EPIC_DISPLAY);
  const [filters, setFilters] = useState<EpicFilter[]>([]);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const highlighted = useSurfaceActiveKey("epics");
  const findRef = useRef<HTMLInputElement>(null);

  const rows = useMemo(() => epicRows(issues, boards), [issues, boards]);
  const visible = useMemo(() => visibleEpicRows(rows, { display, filters, query }), [rows, display, filters, query]);
  const groups = useMemo(() => groupEpicRows(visible, display), [visible, display]);
  const expandedKeys = useMemo(
    () =>
      groups.flatMap((group) =>
        display.layout === "board" || display.grouping === "none" || !collapsed.has(group.value)
          ? group.rows.map((row) => row.epic.key)
          : [],
      ),
    [groups, display.layout, display.grouping, collapsed],
  );
  useFocusSurface("epics", expandedKeys, { active: true, shown: true });
  useCommand("focus-find", () => {
    if (findRef.current) {
      findRef.current.focus();
      findRef.current.select();
    } else setFinding(true);
    return true;
  });
  useLayoutEffect(() => {
    if (finding) focusNode(findRef.current);
  }, [finding]);

  return (
    <section aria-label="Epics" className="absolute inset-0 z-10 flex flex-col bg-panel" data-epics-page="">
      <header className="shrink-0">
        <PageHeader className="gap-1">
          <SidebarToggle />
          <Text as="h2" variant="smallPlus" color="base" className="px-2.5">Epics</Text>
          <NewEpicButton namespace={namespace} />
        </PageHeader>
        <div className="flex min-h-10 items-center gap-2 border-b border-line px-4 py-1.5">
          <Button variant="tab" size="medium" aria-pressed={true} data-active="" className="shrink-0">
            All epics
          </Button>
          <EpicFilters rows={rows} filters={filters} onChange={setFilters} />
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <FindField.Presence open={finding}>
              <FindField
                ref={findRef}
                placeholder="Find in view…"
                defaultValue={query}
                onValueChange={setQuery}
                onClose={() => { setFinding(false); setQuery(""); }}
                className="w-36 min-w-0 sm:w-40"
              >
                <FindField.Clear />
              </FindField>
            </FindField.Presence>
            <EpicDisplayButton display={display} onChange={(next) => {
              if (next.grouping !== display.grouping) setCollapsed(new Set());
              setDisplay(next);
            }} />
          </div>
        </div>
      </header>
      {visible.length > 0 ? (
        <EpicCollection
          groups={groups}
          display={display}
          collapsed={collapsed}
          toggleGroup={(key) => {
            const next = new Set(collapsed);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            setCollapsed(next);
          }}
          orderBy={(ordering) => setDisplay({ ...display, ordering, descending: ordering === display.ordering && !display.descending })}
          highlighted={highlighted}
        />
      ) : (
        <EmptyState icon={<Icon name="layers" size={28} />} title={rows.length ? "No matching epics" : "No epics"} />
      )}
    </section>
  );
}

function NewEpicButton({ namespace }: { namespace: string }) {
  const board = useStore((s) => s.boards.find((b) => b.id === s.board));
  const issues = useBoardIssues(board?.id);
  const typeCatalog = useStore((s) => s.options.types);
  const canEdit = useStore((s) => s.canEdit);
  const typeFor = (projectKey: string) => {
    const types = typeCatalog?.[projectKey];
    if (types) return types.find((type) => type.hierarchyLevel === 1)?.name;
    return issues.find((issue) => issue.project?.key === projectKey && isEpic(issue))?.type;
  };
  const target = board && projectChoices(issues, board)
    .map((project) => ({ board: board.id, project, type: typeFor(project.key) }))
    .find(({ type }) => type !== undefined);
  return (
    <div className="ml-auto shrink-0">
      <Button
        variant="muted"
        size="medium"
        icon={<Icon name="plus" />}
        disabled={!target || !canEdit}
        disabledReason={!target ? "This space has no Epic issue type" : "Local storage is unavailable"}
        onClick={() => {
          if (!target) return;
          shelveLocalDraft(namespace);
          beginCreate({ ...target, title: "" });
        }}
      >
        New epic
      </Button>
    </div>
  );
}
