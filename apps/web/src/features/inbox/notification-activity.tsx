import { fetchApi } from "../../lib/profile";
import { useEffect, useState } from "react";
import { Button, ButtonLink } from "../../components/button";
import { activityLine, type NotificationActivityPage } from "@lira/shared/notification-activity";

async function readActivity(before: number | null, signal: AbortSignal): Promise<NotificationActivityPage> {
  const path = before === null ? "/api/inbox/activity" : `/api/inbox/activity?before=${before}`;
  const response = await fetchApi(path, { signal });
  if (!response.ok) throw new Error("Could not load notification activity.");
  return response.json();
}

export function NotificationActivityScreen() {
  const [pages, setPages] = useState<(number | null)[]>([null]);
  const before = pages.at(-1) ?? null;
  const [result, setResult] = useState<{ before: number | null; data: NotificationActivityPage | null }>();
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      const data = await readActivity(before, abort.signal).catch(() => null);
      if (abort.signal.aborted) return;
      setResult({ before, data });
      // Every page re-reads itself, not just the newest: an Older page used to freeze on the rows it first showed while
      // the feed above it moved on. Its cursor is fixed, so a re-read never shifts a row out from under the reader.
      timer = setTimeout(refresh, 10_000);
    }
    void refresh();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [before]);
  const loaded = result?.before === before;
  const data = loaded ? result.data : null;

  return (
    <section aria-labelledby="notification-activity" className="min-w-0 flex-1 overflow-auto px-6 py-5">
      <div className="mx-auto max-w-4xl">
        <ButtonLink href="/inbox" variant="link" size="small">Back to Inbox</ButtonLink>
        <h2 id="notification-activity" className="mt-3 text-lg font-semibold">Notification activity</h2>
        {!loaded && <p role="status">Loading activity…</p>}
        {loaded && !data && <p role="alert">Could not load notification activity.</p>}
        {data && (
          <>
            <ul aria-label="Source coverage" className="my-4 space-y-1 text-sm text-fg-3">
              {data.coverage.map((entry) => (
                <li key={entry.source}><strong>{entry.source}</strong> · {entry.status}. {entry.detail}</li>
              ))}
            </ul>
            {data.events.length === 0 && <p>No events recorded yet.</p>}
            <ol className="divide-y divide-line">
              {data.events.map((event) => (
                <li key={event.sequence} className="py-3 text-sm">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-fg-3">{event.source}</span>
                    {/^https?:\/\//i.test(event.url)
                      ? <a className="font-semibold underline" href={event.url} target="_blank" rel="noreferrer">{event.title}</a>
                      : <strong>{event.title}</strong>}
                    <time className="text-fg-3" dateTime={new Date(event.seenAt).toISOString()}>
                      {new Date(event.seenAt).toLocaleString()}
                    </time>
                  </div>
                  <p>{activityLine(event)}</p>
                  {event.preview && <p className="text-fg-3">{event.preview}</p>}
                  <p className="mt-1 text-fg-3">
                    <strong>{event.decision}</strong> · {event.reason}
                    {event.repeats > 0 && ` Deduplicated ${event.repeats} repeat observations.`}
                  </p>
                </li>
              ))}
            </ol>
            <div className="mt-3 flex gap-2">
              {pages.length > 1 && <Button variant="secondary" onClick={() => setPages(pages.slice(0, -1))}>Newer</Button>}
              {data.before !== null && <Button variant="secondary" onClick={() => setPages([...pages, data.before])}>Older</Button>}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
