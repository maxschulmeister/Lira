import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { inSprint, sprintDateError, sprintProgress, SPRINT_NAME_MAX } from "@lira/shared/sprint-model";
import { AutoResizingTextArea, TextInput } from "../../components/field";
import { Select } from "../../components/select";
import { Text } from "../../components/text";
import type { Board, Sprint } from "@lira/shared/issue-model";
import type { SprintCommand, SprintDestination } from "@lira/shared/jira-ops";
import { ActionMenu, type ActionEntry } from "../../components/action-menu";
import { Button, IconButton } from "../../components/button";
import { Dialog } from "../../components/dialog";
import { DatePicker } from "../../components/date-picker";
import { Icon } from "../../components/icons";
import { queueSprintWrite } from "../../state/browser-outbox";
import { useStore } from "../../state/store";
import { parseWeekStart } from "@lira/shared/week-start";
import { weekStartKey } from "../../state/browser-preferences";
import { useStoredState } from "../../state/stored-state";

type Action = SprintCommand["action"];
const labels: Record<Action, string> = {
  create: "Create sprint",
  edit: "Edit sprint",
  start: "Start sprint",
  complete: "Complete sprint",
  delete: "Delete sprint",
};

export function CreateSprint({ board }: { board: Board }) {
  const writable = useStore((s) => s.writable);
  const [open, show] = useState(false);
  if (!writable) return null;
  return (
    <>
      <Button variant="secondary" size="medium" icon={<Icon name="plus" />} onClick={() => show(true)}>Create sprint</Button>
      {open && <SprintDialog board={board} action="create" close={() => show(false)} />}
    </>
  );
}

/** The backlog's "Start sprint" on the next future sprint's group header. */
export function StartSprint({ board, sprint }: { board: Board; sprint: Sprint }) {
  const writable = useStore((s) => s.writable);
  const [open, show] = useState(false);
  if (!writable || sprint.originBoardId !== board.id) return null;
  return (
    <>
      <Button variant="secondary" size="small" onClick={() => show(true)}>Start sprint</Button>
      {open && <SprintDialog board={board} action="start" sprint={sprint} close={() => show(false)} />}
    </>
  );
}

export function SprintActions({ board, sprint }: { board: Board; sprint: Sprint }) {
  const writable = useStore((s) => s.writable);
  const [menu, openMenu] = useState<HTMLElement | null>(null);
  const [dialog, openDialog] = useState<Exclude<Action, "create"> | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!writable || sprint.originBoardId !== board.id) return null;
  const entries = (actions: Exclude<Action, "create">[]): ActionEntry[] => actions.map((action) => ({
    name: labels[action],
    run: () => { openMenu(null); openDialog(action); },
  }));
  return (
    <>
      <IconButton ref={trigger} label={`Options for ${sprint.name}`} variant="muted" size="small" className="ml-auto shrink-0"
        onClick={(event) => openMenu(event.currentTarget)}>
        <Icon name="dots" />
      </IconButton>
      {menu && <ActionMenu label={`Options for ${sprint.name}`} anchor={menu} close={() => openMenu(null)}
        entries={entries(sprint.state === "future" ? ["edit", "start", "delete"] : sprint.state === "active" ? ["edit", "complete"] : ["edit"])} />}
      {dialog && <SprintDialog board={board} action={dialog} sprint={sprint} close={() => {
        openDialog(null);
        // The dialog opened from a menu that closed first, so it has no focus of its own to restore.
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) trigger.current?.focus();
        });
      }} />}
    </>
  );
}

function localTime(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
const toIso = (value: string) => value ? new Date(value).toISOString() : undefined;

/** A labelled control in the dialog, as the setup form lays its fields out. */
function Labelled({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id}><Text variant="miniPlus" color="base">{label}</Text></label>
      {children}
    </div>
  );
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function SprintDialog({ board, action, sprint, close }: {
  board: Board; close: () => void;
} & ({ action: "create"; sprint?: undefined } | { action: Exclude<Action, "create">; sprint: Sprint })) {
  const [name, setName] = useState(sprint?.name ?? "");
  const [goal, setGoal] = useState(sprint?.goal ?? "");
  const [start, setStart] = useState(() => localTime(sprint?.startDate ?? (action === "start" ? new Date().toISOString() : undefined)));
  const [end, setEnd] = useState(() => localTime(sprint?.endDate ?? (action === "start" ? new Date(Date.now() + 14 * 86_400_000).toISOString() : undefined)));
  const [firstDayOfWeek] = useStoredState(weekStartKey(), parseWeekStart, undefined);
  const [next, setNext] = useState("backlog");
  const [nextName, setNextName] = useState("");
  // One sprint command per dialog: a double click on the submit button, or a click on the closing dialog's button, is the
  // same submit, and a create is never made twice (qa-planning-1).
  const client = useRef(crypto.randomUUID()),
    submitting = useRef(false);
  // The date error follows the dates as they change: a range corrected after a refused submit clears at once.
  const [attempted, setAttempted] = useState(false);
  const label = labels[action];
  const details = action === "create" || action === "edit";
  const dates = action === "start" || (details && sprint?.state !== "closed");
  const requiredDates = action === "start";
  const error = attempted && dates ? sprintDateError(toIso(start), toIso(end)) : undefined;
  const future = board.sprints?.filter((item) => item.state === "future" && item.originBoardId === board.id) ?? [];
  const issues = useStore((s) => s.issues);
  const summary = useMemo(() => {
    if (action !== "complete") return { completed: 0, open: 0 };
    const members = inSprint(sprint, [...issues.values()]);
    const completed = members.filter((issue) => sprintProgress(board, sprint, issue) === "completed").length;
    return { completed, open: members.length - completed };
  }, [action, board, sprint, issues]);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current) return;
    const startDate = toIso(start), endDate = toIso(end);
    if (dates && sprintDateError(startDate, endDate)) {
      setAttempted(true);
      return;
    }
    let command: SprintCommand;
    switch (action) {
      case "create":
        if (!name.trim()) return;
        command = { action, details: { name: name.trim(), goal, startDate, endDate } };
        break;
      case "edit":
        if (!name.trim()) return;
        command = { action, id: sprint.id, details: { name: name.trim(), goal, startDate, endDate } };
        break;
      case "start":
        if (!startDate || !endDate) return;
        command = { action, id: sprint.id, startDate, endDate };
        break;
      case "complete": {
        if (next === "new" && !nextName.trim()) return;
        const destination: SprintDestination = next === "new" ? { kind: "new", name: nextName.trim() }
          : next === "backlog" ? { kind: "backlog" } : { kind: "sprint", id: Number(next) };
        command = { action, id: sprint.id, destination };
        break;
      }
      case "delete":
        command = { action, id: sprint.id };
    }
    queueSprintWrite(board.id, command, client.current);
    submitting.current = true;
    close();
  };
  return (
    <Dialog label={label} close={close} width={480}>
      <Dialog.Header><Dialog.Title>{label}</Dialog.Title><Dialog.Close /></Dialog.Header>
      <form onSubmit={submit}>
        <Dialog.Body className="grid gap-4 text-[13px]">
          {details && <>
            <Labelled id="sprint-name" label="Name">
              <TextInput id="sprint-name" data-autofocus required maxLength={SPRINT_NAME_MAX} className="w-full" value={name} onChange={(e) => setName(e.currentTarget.value)} />
            </Labelled>
            <Labelled id="sprint-goal" label="Goal">
              <AutoResizingTextArea id="sprint-goal" className="w-full" value={goal} onChange={(e) => setGoal(e.currentTarget.value)} />
            </Labelled>
          </>}
          {dates && <div className="grid gap-4 sm:grid-cols-2">
            <Labelled id="sprint-start" label="Start date">
              <DatePicker id="sprint-start" label="Start date" required={requiredDates} value={start} onChange={setStart} firstDayOfWeek={firstDayOfWeek} />
            </Labelled>
            <Labelled id="sprint-end" label="End date">
              <DatePicker id="sprint-end" label="End date" required={requiredDates} value={end} onChange={setEnd} firstDayOfWeek={firstDayOfWeek} />
            </Labelled>
          </div>}
          {action === "complete" && <>
            {/* Jira's complete dialog: what the sprint holds, then where its open issues go. */}
            <Text as="p" variant="regular" color="base" data-sprint-summary>
              This sprint contains {plural(summary.completed, "completed issue")} and {plural(summary.open, "open issue")}.
            </Text>
            {summary.open > 0 && (
              <div className="flex items-center justify-between gap-3">
                <Text variant="miniPlus" color="base">Move open issues to</Text>
                <Select label="Move open issues to" value={next} onValueChange={setNext} align="end">
                  <Select.Option value="backlog" icon={<Icon name="cycle-none" />}>Backlog</Select.Option>
                  {future.map((item) => <Select.Option key={item.id} value={String(item.id)} icon={<Icon name="cycle" />}>{item.name}</Select.Option>)}
                  <Select.Option value="new" icon={<Icon name="plus" />}>New sprint</Select.Option>
                </Select>
              </div>
            )}
            {summary.open > 0 && next === "new" && (
              <Labelled id="sprint-next-name" label="New sprint name">
                <TextInput id="sprint-next-name" required maxLength={SPRINT_NAME_MAX} className="w-full" value={nextName} onChange={(e) => setNextName(e.currentTarget.value)} />
              </Labelled>
            )}
          </>}
          {action === "delete" && <Text as="p" color="base">Delete {sprint.name}? Its issues will return to the backlog.</Text>}
          {error && <Text as="p" role="alert" color="inherit" className="text-[var(--red-base)]">{error}</Text>}
        </Dialog.Body>
        <Dialog.Footer>
          <Button variant="secondary" type="button" onClick={close}>Cancel</Button>
          <Button variant={action === "delete" ? "dangerous" : "primary"} type="submit">{label}</Button>
        </Dialog.Footer>
      </form>
    </Dialog>
  );
}
