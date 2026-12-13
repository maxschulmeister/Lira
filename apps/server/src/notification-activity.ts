import { localOnly } from "@lira/shared/local-request";
import type { Database } from "bun:sqlite";
import type {
  NotificationActivity,
  NotificationActivityPage,
  NotificationCoverage,
  NotificationDecision,
  NotificationObservation,
} from "@lira/shared/notification-activity";

export function createNotificationActivity(db: Database, now = Date.now) {
  db.run(`
    CREATE TABLE IF NOT EXISTS notification_activity (
      sequence INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      id TEXT NOT NULL,
      thread TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      title TEXT NOT NULL,
      actor TEXT NOT NULL,
      message TEXT NOT NULL,
      preview TEXT NOT NULL,
      url TEXT NOT NULL,
      kind TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      repeats INTEGER NOT NULL DEFAULT 0,
      UNIQUE (source, id)
    );
    CREATE TABLE IF NOT EXISTS notification_coverage (
      source TEXT PRIMARY KEY,
      checked_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      detail TEXT NOT NULL
    )
  `);
  db.transaction(() => {
    db.run("DELETE FROM notification_activity WHERE source = 'GitHub'");
    db.run("DELETE FROM notification_coverage WHERE source = 'GitHub'");
  })();
  const observe = db.query(`
    INSERT INTO notification_activity
      (source, id, thread, occurred_at, seen_at, title, actor, message, preview, url, kind, decision, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, id) DO UPDATE SET repeats = repeats + 1
  `);
  const report = db.query(`
    UPDATE notification_activity SET decision = 'desktop submitted', reason = ?
    WHERE source = ? AND id = ? AND decision IN ('Inbox only', 'grouped')
  `);
  const groups = db.query<{ found: number }, [string, string]>(
    "SELECT 1 AS found FROM notification_activity WHERE source = ? AND thread = ? LIMIT 1",
  );
  db.run("CREATE INDEX IF NOT EXISTS notification_activity_thread ON notification_activity(source, thread)");
  const groupContext = db.query<Pick<NotificationObservation, "source" | "thread" | "title" | "url">, [string]>(
    "SELECT source, thread, title, url FROM notification_activity WHERE thread = ? ORDER BY sequence DESC LIMIT 1",
  );
  db.run("CREATE INDEX IF NOT EXISTS notification_activity_context ON notification_activity(thread, sequence)");
  const recent = db.query<NotificationActivity, [number | null, number | null]>(`
    SELECT sequence, source, id, thread, occurred_at AS occurredAt, seen_at AS seenAt,
      title, actor, message, preview, url, kind, decision, reason, repeats
    FROM notification_activity WHERE (? IS NULL OR sequence < ?)
    ORDER BY sequence DESC LIMIT 51
  `);
  const health = db.query<NotificationCoverage, []>(
    "SELECT source, checked_at AS checkedAt, status, detail FROM notification_coverage ORDER BY source",
  );
  const check = db.query(`
    INSERT INTO notification_coverage (source, checked_at, status, detail) VALUES (?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET checked_at=excluded.checked_at, status=excluded.status, detail=excluded.detail
  `);
  const missed = db.query<{ count: number }, [number, number, string]>(`
    SELECT COUNT(*) AS count FROM notification_activity
    WHERE seen_at <= ?1 AND julianday(occurred_at) > julianday(?2 / 1000.0, 'unixepoch')
      AND decision IN ('Inbox only', 'grouped') AND (actor = '' OR actor <> ?3)
      AND reason <> 'Included in the catch-up summary.'
  `);
  const summarize = db.query(`
    UPDATE notification_activity SET decision = 'grouped', reason = 'Included in the catch-up summary.'
    WHERE seen_at <= ?1 AND julianday(occurred_at) > julianday(?2 / 1000.0, 'unixepoch')
      AND decision IN ('Inbox only', 'grouped') AND (actor = '' OR actor <> ?3)
  `);
  return {
    groupContext: (thread: string) => groupContext.get(thread),
    observe: db.transaction((events: readonly NotificationObservation[]) => {
      const seenAt = now();
      for (const event of events) {
        const { source, id, thread, occurredAt, title, actor, message, preview, url, kind } = event;
        const grouped = groups.get(source, thread) !== null;
        const decision: NotificationDecision = grouped ? "grouped" : "Inbox only";
        const reason = grouped
          ? "Shown with other activity about this item."
          : "Received from the provider feed.";
        observe.run(source, id, thread, occurredAt, seenAt, title, actor, message, preview, url, kind, decision, reason);
      }
    }),
    reportSubmission(source: NotificationObservation["source"], id: string) {
      report.run("Browser accepted the desktop notification request.", source, id);
    },
    catchUp(since: number, actor: string) {
      const through = now();
      return { through, count: missed.get(through, since, actor)?.count ?? 0 };
    },
    reportSummary(since: number, through: number, actor: string) {
      summarize.run(through, since, actor);
    },
    check(source: NotificationCoverage["source"], status: NotificationCoverage["status"], detail: string) {
      check.run(source, now(), status, detail);
    },
    page(before: number | null): NotificationActivityPage {
      const rows = recent.all(before, before);
      return { events: rows.slice(0, 50), before: rows.length > 50 ? rows[49]!.sequence : null, coverage: health.all() };
    },
  };
}

export function notificationActivityRoutes(
  activity?: ReturnType<typeof createNotificationActivity>,
  ensureCoverage?: () => Promise<void>,
) {
  return {
    GET: localOnly(async (req: Request) => {
      if (!activity) return new Response(null, { status: 404 });
      const param = new URL(req.url).searchParams.get("before");
      const before = param === null ? null : Number(param);
      if (before !== null && (!Number.isSafeInteger(before) || before < 1)) {
        return new Response("Invalid cursor", { status: 400 });
      }
      // The page says what is covered as of now, not as of the last bell read (D6).
      await ensureCoverage?.();
      return Response.json(activity.page(before), { headers: { "Cache-Control": "no-store" } });
    }),
    POST: localOnly(async (req: Request) => {
      if (!activity) return new Response(null, { status: 404 });
      const body: unknown = await req.json().catch(() => null);
      if (!body || typeof body !== "object" || !("source" in body) || !("id" in body) ||
        (body.source !== "Jira" && body.source !== "Confluence") ||
        typeof body.id !== "string" || body.id.length > 500) {
        return new Response("Invalid notification", { status: 400 });
      }
      activity.reportSubmission(body.source, body.id);
      return new Response(null, { status: 204 });
    }),
  };
}

export function notificationCatchUpRoutes(
  activity: ReturnType<typeof createNotificationActivity> | undefined,
  profile: () => Promise<{ user: { name: string } }>,
  refresh: () => Promise<unknown>,
) {
  return {
    GET: localOnly(async (req: Request) => {
      if (!activity) return new Response(null, { status: 404 });
      const since = Number(new URL(req.url).searchParams.get("since"));
      if (!Number.isSafeInteger(since) || since < 1 || since > Date.now()) {
        return new Response("Invalid catch-up time", { status: 400 });
      }
      try {
        await refresh();
      } catch {
        return new Response("Inbox refresh failed", { status: 503 });
      }
      const { user } = await profile();
      return Response.json(activity.catchUp(since, user.name), { headers: { "Cache-Control": "no-store" } });
    }),
    POST: localOnly(async (req: Request) => {
      if (!activity) return new Response(null, { status: 404 });
      const body: unknown = await req.json().catch(() => null);
      if (!body || typeof body !== "object" || !("since" in body) || !("through" in body) ||
        typeof body.since !== "number" || typeof body.through !== "number" ||
        !Number.isSafeInteger(body.since) || !Number.isSafeInteger(body.through) ||
        body.since < 1 || body.through <= body.since || body.through > Date.now()) {
        return new Response("Invalid catch-up interval", { status: 400 });
      }
      const { user } = await profile();
      activity.reportSummary(body.since, body.through, user.name);
      return new Response(null, { status: 204 });
    }),
  };
}
