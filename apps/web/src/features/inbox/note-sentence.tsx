import { Fragment, useLayoutEffect, useRef } from "react";
import { describeActivity, wordedWithControl } from "../issue/activity-entry";
import { historyEvents } from "../issue/issue-activity";
import { notifiedChanges } from "../issue/jira-history";
import { useIssueHistory } from "../../state/issue-history-query";
import { useStore } from "../../state/store";
import { bareUpdate, type InboxNote } from "@lira/shared/inbox-model";
import type { Issue } from "@lira/shared/issue-model";

type Props = {
  note: Pick<InboxNote, "actor" | "kind" | "message" | "time">;
  issueKey: string;
  /** Jira's sentence, in Linear's words (`describe`). */
  fallback: string;
  /** Reads the history again when the issue has no `updated` to key it by: the row's head notification. */
  head: string;
  /** The words shown, for the row's accessible name. */
  onText?: (text: string | undefined) => void;
};

/** A notification's sentence. Jira's "Sam updated a task" names no change; the issue's history holds it. */
export function NoteSentence(props: Props) {
  return bareUpdate(props.note, props.issueKey) ? <NamedChange {...props} /> : props.fallback;
}

/** The actor's changelog entry from the notification's moment, in Linear's history words after the actor ("Sam added component
 *  Payments"), as Linear's own property notification reads ("set priority as urgent"): Linear has none for other field changes.
 *  A change worded with a link or an issue stays Jira's sentence, since the row is a link itself. */
function NamedChange({ note, issueKey, fallback, head, onText }: Props) {
  const issue = useStore((s) => s.issues.get(issueKey)),
    stamp = useStore((s) => s.full.get(issueKey)?.fields?.updated ?? s.issues.get(issueKey)?.updated);
  const history = useIssueHistory(issueKey, stamp ?? head);
  const events = historyEvents(notifiedChanges(history, note.actor?.name, note.time)).filter((e) => !wordedWithControl(e));
  const words = useRef<HTMLSpanElement>(null),
    shown = events.map((e) => e.id).join();
  useLayoutEffect(() => {
    onText?.(shown ? (words.current?.textContent ?? undefined) : undefined);
    return () => onText?.(undefined);
  }, [shown, onText]);
  if (!events.length) return fallback;
  const subject = issue ?? ({ key: issueKey } as Issue);
  return (
    <span ref={words} data-inbox-change>
      {note.actor?.name ?? "Someone"}{" "}
      {events.map((event, i) => (
        <Fragment key={event.id}>
          {i > 0 && " and "}
          {describeActivity(event, subject)}
        </Fragment>
      ))}
    </span>
  );
}
