import { useId, useMemo, type ReactNode } from "react";
import type { Board, Issue, Sprint } from "@lira/shared/issue-model";
import { sprintScope } from "@lira/shared/view-model";
import {
  burnUp, daysLeft, percent, sprintCapacity, sprintRange, sprintStatus, sprintTotals, type BurnUp, type SprintTotals,
} from "@lira/shared/sprint-model";
import { GROUP_BAND, groupBand } from "../../components/group-band";
import { Icon, ProgressRing } from "../../components/icons";
import { LabelChip } from "../../components/label-chip";
import { useStore } from "../../state/store";
import { CreateSprint, SprintActions } from "./sprint-controls";
import { navigate } from "../navigation/app-navigation";

export function openSprint(board: number, sprint: Sprint) {
  navigate({ board, scope: sprintScope(sprint.id), selected: null, panel: false });
}

/** The store's clock, which ticks the remaining days and today's point on the graph. */
function useNow() {
  const clock = useStore((s) => s.clock);
  // oxlint-disable-next-line react/purity -- clock re-renders the dates, including when the view opens.
  return Math.max(clock, Date.now());
}

/** Linear's cycle dates, "Dec 5 → Dec 19", with the year only outside this year. */
export function SprintRange({ sprint, now }: { sprint: Sprint; now: number }) {
  const range = sprintRange(sprint, now);
  return <span className="whitespace-nowrap tabular-nums" data-sprint-range>{range ?? "No dates"}</span>;
}

function DaysLeft({ sprint, now }: { sprint: Sprint; now: number }) {
  const days = daysLeft(sprint, now);
  if (days === undefined) return null;
  const n = Math.abs(days);
  return (
    <span className={`whitespace-nowrap ${days < 0 ? "text-(--red-text)" : ""}`}>
      {n} {n === 1 ? "day" : "days"} {days < 0 ? "overdue" : "left"}
    </span>
  );
}

const unitText = (totals: SprintTotals, board: Board, n: number) =>
  totals.unit === "points" ? `${n} ${board.estimation!.name.toLowerCase()}` : `${n} ${n === 1 ? "issue" : "issues"}`;

/** The compact line above an active or selected sprint's issues: Linear keeps the rest in the details panel (`]`). */
export function SprintBar({ board, sprint, issues, clickable = false }: {
  board: Board; sprint: Sprint; issues: Issue[]; clickable?: boolean;
}) {
  const now = useNow();
  const totals = useMemo(() => sprintTotals(board, sprint, issues), [board, sprint, issues]);
  const done = percent(totals.completed, totals.scope);
  return (
    <div className="flex h-9 min-w-0 items-center gap-2 px-4 text-[12px] text-fg-3" data-sprint-bar={sprint.id}>
      <Icon name="cycle" />
      {clickable ? (
        <button type="button" className="min-w-0 truncate text-[13px] font-medium text-fg hover:underline"
          onClick={() => openSprint(board.id, sprint)}>{sprint.name}</button>
      ) : <h2 className="min-w-0 truncate text-[13px] font-medium text-fg">{sprint.name}</h2>}
      <SprintRange sprint={sprint} now={now} />
      <DaysLeft sprint={sprint} now={now} />
      {sprint.goal && <span className="min-w-0 truncate" title={sprint.goal}>{sprint.goal}</span>}
      {sprint.state !== "future" && (
        <span className="flex shrink-0 items-center gap-1.5" role="progressbar" aria-label={`${sprint.name} progress`}
          aria-valuenow={totals.completed} aria-valuemin={0} aria-valuemax={Math.max(1, totals.scope)}>
          <ProgressRing value={done / 100} />
          <span className="tabular-nums">{done}%</span>
        </span>
      )}
      <SprintActions board={board} sprint={sprint} />
    </div>
  );
}

const LEGEND = [
  ["scope", "Scope", "var(--fg-4)"],
  ["started", "Started", "var(--st-progress)"],
  ["completed", "Completed", "var(--st-done)"],
] as const;

function ProgressLegend({ board, totals }: { board: Board; totals: SprintTotals }) {
  return (
    <dl className="grid grid-cols-3 gap-2" aria-label="Progress">
      {LEGEND.map(([key, label, color]) => (
        <div key={key} className="grid gap-1" data-progress-legend={key}>
          <dt className="flex items-center gap-1.5 text-[12px] text-fg-3">
            <span aria-hidden className="size-2 rounded-[2px]" style={{ background: color }} />
            {label}
          </dt>
          <dd className="flex items-center gap-1 text-[13px] text-fg tabular-nums">
            {totals.unit === "points" && <Icon name="estimate" />}
            <span title={unitText(totals, board, totals[key])}>{totals[key]}</span>
            {key !== "scope" && <span className="text-fg-3">· {percent(totals[key], totals.scope)}%</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const W = 268, H = 112, PAD = 4;
const dayLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

/** Linear's cycle graph: scope, started and completed lines through today, the dotted target and hatched weekends. */
export function BurnUpGraph({ data, label }: { data: BurnUp; label: string }) {
  const n = data.days.length;
  const x = (i: number) => (n > 1 ? (i / (n - 1)) * W : W / 2);
  const y = (v: number) => H - PAD - (v / data.max) * (H - PAD * 2);
  const path = (values: number[]) => values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const step = n > 1 ? W / (n - 1) : W;
  const hatch = useId();
  const ticks = [0, Math.floor((n - 1) / 2), n - 1].filter((v, i, all) => all.indexOf(v) === i);
  return (
    <figure className="grid gap-1" aria-label={label} data-burn-up>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[112px] w-full overflow-visible" role="img" aria-label={label}>
        <defs>
          <pattern id={hatch} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="4" stroke="var(--line-2)" strokeWidth="1.5" />
          </pattern>
        </defs>
        {data.weekend.map((weekend, i) => weekend && (
          <rect key={i} x={Math.max(0, x(i) - step / 2)} y={0} width={step} height={H} fill={`url(#${CSS.escape(hatch)})`} />
        ))}
        <line x1={0} x2={W} y1={H - PAD} y2={H - PAD} stroke="var(--line-2)" />
        <path d={path(data.target)} fill="none" stroke="var(--st-done)" strokeOpacity=".5" strokeDasharray="2 3" strokeWidth="1.5" />
        <path d={path(data.scope)} fill="none" stroke="var(--fg-4)" strokeWidth="1.5" data-series="scope" />
        <path d={path(data.started.map((v, i) => v + data.completed[i]!))} fill="none" stroke="var(--st-progress)" strokeWidth="1.5" data-series="started" />
        <path d={path(data.completed)} fill="none" stroke="var(--st-done)" strokeWidth="1.5" data-series="completed" />
      </svg>
      <div className="relative h-4 text-[11px] text-fg-4 tabular-nums">
        {ticks.map((i) => (
          <span key={i} className="absolute -translate-x-1/2 whitespace-nowrap first:translate-x-0 last:-translate-x-full"
            style={{ left: `${(x(i) / W) * 100}%` }}>{dayLabel.format(data.days[i])}</span>
        ))}
      </div>
    </figure>
  );
}

/** A sprint's block at the top of the details panel, as Linear's cycle sidebar: chips, name and menu, goal, progress, graph. */
export function SprintDetails({ board, sprint, issues }: { board: Board; sprint: Sprint; issues: Issue[] }) {
  const now = useNow();
  const totals = useMemo(() => sprintTotals(board, sprint, issues), [board, sprint, issues]);
  const graph = useMemo(() => burnUp(board, sprint, issues, now), [board, sprint, issues, now]);
  return (
    <section aria-label={`${sprint.name} details`} className="mb-6 grid gap-3" data-sprint-details={sprint.id}>
      <div className="flex flex-wrap gap-1.5">
        <LabelChip><LabelChip.Text>{sprintStatus(board, sprint)}</LabelChip.Text></LabelChip>
        <LabelChip><LabelChip.Text><SprintRange sprint={sprint} now={now} /></LabelChip.Text></LabelChip>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="cycle" />
        <h3 className="min-w-0 truncate text-[15px] font-semibold text-fg">{sprint.name}</h3>
        <SprintActions board={board} sprint={sprint} />
      </div>
      {sprint.goal && <p className="whitespace-pre-wrap text-[13px] text-fg-2">{sprint.goal}</p>}
      <div className="text-[12px] font-medium text-fg-2">Progress</div>
      <ProgressLegend board={board} totals={totals} />
      {graph && graph.scope.length > 0 && <BurnUpGraph data={graph} label={`${sprint.name} burn-up`} />}
    </section>
  );
}

const SECTIONS = [
  ["active", "Current"],
  ["future", "Upcoming"],
  ["closed", "Past"],
] as const;

/** j/k and the arrows walk the Sprints page's rows (shortcuts.tsx `move`); Enter opens the focused one. False when it isn't shown. */
export function stepSprintRows(direction: number): boolean {
  // Every board's view stays mounted, hidden: step the shown one's rows.
  const page = [...document.querySelectorAll<HTMLElement>("[data-sprint-catalog]")].find((el) => el.offsetParent);
  if (!page) return false;
  const rows = [...page.querySelectorAll<HTMLElement>("[data-sprint-open]")];
  const at = rows.indexOf(document.activeElement as HTMLElement);
  rows[at < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, at + direction))]?.focus();
  return true;
}

function SprintRow({ board, sprint, issues, capacity, now }: {
  board: Board; sprint: Sprint; issues: Issue[]; capacity: number | undefined; now: number;
}) {
  const totals = useMemo(() => sprintTotals(board, sprint, issues), [board, sprint, issues]);
  const graph = useMemo(() => (sprint.state === "active" ? burnUp(board, sprint, issues, now) : undefined), [board, sprint, issues, now]);
  const status = sprintStatus(board, sprint);
  const load = capacity ? totals.scope / capacity : undefined;
  return (
    <div role="listitem" data-sprint-row={sprint.id}
      className="group relative grid gap-3 rounded-md px-2 py-1.5 text-[13px] after:absolute after:inset-x-2 after:bottom-0 after:h-px after:bg-row-line last:after:hidden hover:bg-hover-tint">
      <div className="flex min-w-0 items-center gap-3">
        <button type="button" data-sprint-open className="flex min-w-0 items-center gap-2 rounded-sm text-fg outline-none after:absolute after:inset-0 focus-visible:after:outline focus-visible:after:rounded-md focus-visible:after:outline-1 focus-visible:after:-outline-offset-1 focus-visible:after:outline-accent"
          onClick={() => openSprint(board.id, sprint)}>
          <Icon name="cycle" />
          <span className="truncate font-medium">{sprint.name}</span>
        </button>
        <span className="ml-auto flex shrink-0 items-center gap-3 text-[12px] text-fg-3">
          <SprintRange sprint={sprint} now={now} />
          <LabelChip className="max-sm:hidden"><LabelChip.Text>{status}</LabelChip.Text></LabelChip>
          {sprint.state === "future" && load !== undefined && (
            <span className="flex items-center gap-1.5" title="Scope against the mean completed work of the last three sprints" data-sprint-capacity>
              <ProgressRing value={Math.min(1, load)} />{Math.round(load * 100)}% of capacity
            </span>
          )}
          <span className="tabular-nums" data-sprint-scope>{unitText(totals, board, totals.scope)}</span>
          {sprint.state !== "future" && (
            <span className="flex items-center gap-1.5 tabular-nums">
              <ProgressRing value={totals.scope ? totals.completed / totals.scope : 0} />{percent(totals.completed, totals.scope)}%
            </span>
          )}
        </span>
        <span className="relative z-[1]"><SprintActions board={board} sprint={sprint} /></span>
      </div>
      {graph && graph.scope.length > 0 && (
        <div className="grid gap-3 pl-6 md:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
          <BurnUpGraph data={graph} label={`${sprint.name} burn-up`} />
          <div className="w-full max-w-[360px] self-center"><ProgressLegend board={board} totals={totals} /></div>
        </div>
      )}
      {sprint.goal && <p className="truncate pl-6 text-[12px] text-fg-3" title={sprint.goal}>{sprint.goal}</p>}
    </div>
  );
}

export function SprintCatalog({ board, issues }: { board: Board; issues: Issue[] }) {
  const now = useNow();
  const capacity = useMemo(() => sprintCapacity(board, issues), [board, issues]);
  return (
    <div data-sprint-catalog className="ui-scroll-stable flex w-full flex-col content-start gap-4 overflow-auto pr-[max(0px,calc(10px-var(--scrollbar-width)))] pb-4 pl-2.5">
      <div className="-mb-4 flex h-11 shrink-0 items-center justify-end px-1.5"><CreateSprint board={board} /></div>
      {!board.sprints?.length && <p className="pt-4 pl-2 text-[13px] text-fg-3">No sprints yet.</p>}
      {SECTIONS.map(([state, label]) => {
        const sprints = board.sprints?.filter((sprint) => sprint.state === state) ?? [];
        if (state === "closed") sprints.sort((a, b) => (b.completeDate ?? b.endDate ?? "").localeCompare(a.completeDate ?? a.endDate ?? ""));
        if (!sprints.length) return null;
        return (
          <section key={state} aria-label={`${label} sprints`}>
            <SectionHeader count={sprints.length}>{label}</SectionHeader>
            <div role="list">
              {sprints.map((sprint) => (
                <SprintRow key={sprint.id} board={board} sprint={sprint} issues={issues} capacity={capacity} now={now} />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function SectionHeader({ children, count }: { children: ReactNode; count: number }) {
  return (
    <h2 className={`${GROUP_BAND} mb-0.5`} style={groupBand()}>
      {children}<span className="tabular-nums">{count}</span>
    </h2>
  );
}
