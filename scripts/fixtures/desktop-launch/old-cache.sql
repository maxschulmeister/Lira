-- A cache.db as an older Lira left it, for `bun run smoke:desktop`: the packaged server must migrate it forward, as it
-- does for every upgrading user. Made-up keys, names and text only.
-- Older on purpose:
--   * issues carry one `board`/`seen` pair each (before issue_boards) and keep description/commentText inside `slim`;
--   * meta has no slim-version, fields:1 is "4" (before per-board membership), config:1 has no project, and an orphaned
--     view-default entry (defaults moved to the browser);
--   * the Jira account is the one cached by the last start that reached Jira (`profile`);
--   * the created-issue receipts are the two-column table that lived in cache.db before user.db existed;
--   * saved-view imports still live in cache.db.
-- No `source` row: the smoke test's fake site is on a port chosen at run time, and the server records it on first start.
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
INSERT INTO meta VALUES
  ('config:1', '{"id":1,"name":"Launch fixture board","columns":[{"name":"To Do","statuses":[{"id":"1","name":"To Do","category":"new"}]},{"name":"Done","statuses":[{"id":"3","name":"Done","category":"done"}]}]}'),
  ('full:1', '1767225600000'),
  ('inc:1', '1767225600000'),
  ('fields:1', '4'),
  ('view-default:1', '{"layout":"board"}'),
  ('profile', '{"id":"launch-account-1","name":"Launch Fixture"}');

CREATE TABLE issues (key TEXT PRIMARY KEY, slim TEXT NOT NULL, full TEXT NOT NULL, board INTEGER, seen INTEGER);
INSERT INTO issues VALUES
  ('LCH-1',
   '{"key":"LCH-1","summary":"Kept from an older Lira","status":"To Do","description":"Written by a build from before issue_boards.","commentText":""}',
   '{"id":"101","key":"LCH-1","fields":{"summary":"Kept from an older Lira","labels":[],"status":{"id":"1","name":"To Do","statusCategory":{"key":"new","name":"To Do"}},"issuetype":{"id":"1","name":"Task","hierarchyLevel":0},"project":{"id":"1","key":"LCH","name":"Launch fixture"},"created":"2026-01-01T00:00:00.000Z","updated":"2026-01-01T00:00:00.000Z"}}',
   1, 1767225600000),
  ('LCH-2',
   '{"key":"LCH-2","summary":"Finished before the upgrade","status":"Done","description":"","commentText":"A made-up comment."}',
   '{"id":"102","key":"LCH-2","fields":{"summary":"Finished before the upgrade","labels":[],"status":{"id":"3","name":"Done","statusCategory":{"key":"done","name":"Done"}},"issuetype":{"id":"1","name":"Task","hierarchyLevel":0},"project":{"id":"1","key":"LCH","name":"Launch fixture"},"created":"2026-01-01T00:00:00.000Z","updated":"2026-01-01T00:00:00.000Z"}}',
   1, 1767225600000);

CREATE TABLE created_issues (client TEXT PRIMARY KEY, key TEXT NOT NULL);
INSERT INTO created_issues VALUES ('launch-fixture-client', 'LCH-1');

CREATE TABLE view_imports (namespace TEXT PRIMARY KEY);
INSERT INTO view_imports VALUES ('launch-fixture');
