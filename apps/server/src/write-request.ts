import type { Op, SprintCommand, SprintDetails, SprintDestination } from "@lira/shared/jira-ops";
import type { AdfNode } from "@lira/shared/document";
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const optionalText = (value: unknown) => value === undefined || typeof value === "string";
const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === "string");
function node(value: unknown, depth = 0): value is AdfNode {
  return depth < 100 && object(value) && typeof value.type === "string" && optionalText(value.text) &&
    (value.attrs === undefined || object(value.attrs)) &&
    (value.version === undefined || typeof value.version === "number") &&
    (value.marks === undefined || (Array.isArray(value.marks) && value.marks.every(mark => object(mark) && typeof mark.type === "string" && (mark.attrs === undefined || object(mark.attrs))))) &&
    (value.content === undefined || (Array.isArray(value.content) && value.content.every(child => node(child, depth + 1))));
}
const document = (value: unknown) => node(value) && value.type === "doc" && value.version === 1;
function fields(value: unknown): value is Extract<Op, { op: "fields" }>["fields"] {
  if (!object(value)) return false;
  return Object.entries(value).every(([key, v]) => {
    switch (key) {
      case "summary": case "descriptionBase": case "descriptionBaseDigest": case "type": case "status": return typeof v === "string";
      case "priority": case "assignee": case "due": case "parent": case "project": return v === null || typeof v === "string";
      case "description": return v === null || typeof v === "string" || document(v);
      case "labels": case "milestones": return texts(v);
      case "estimate": return v === null || (typeof v === "number" && Number.isFinite(v));
      case "labelEdits": return object(v) && texts(v.add) && texts(v.remove);
      default: return false;
    }
  });
}
const positiveId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const date = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const optionalDate = (value: unknown) => value === undefined || date(value);
const sprintDetails = (value: unknown): value is SprintDetails =>
  object(value) && nonempty(value.name) && typeof value.goal === "string" && optionalDate(value.startDate) && optionalDate(value.endDate) &&
  (!date(value.startDate) || !date(value.endDate) || Date.parse(value.startDate) < Date.parse(value.endDate));
const sprintDestination = (value: unknown): value is SprintDestination => object(value) && (
  value.kind === "backlog" || (value.kind === "sprint" && positiveId(value.id)) || (value.kind === "new" && nonempty(value.name))
);
export function isSprintCommand(value: unknown): value is SprintCommand {
  if (!object(value)) return false;
  if (value.action === "create") return sprintDetails(value.details);
  if (!positiveId(value.id)) return false;
  switch (value.action) {
    case "edit": return sprintDetails(value.details);
    case "start": return date(value.startDate) && date(value.endDate) && Date.parse(value.startDate) < Date.parse(value.endDate);
    case "complete": return sprintDestination(value.destination);
    case "delete": return true;
    default: return false;
  }
}

function op(value: unknown): value is Op {
  if (!object(value)) return false;
  switch (value.op) {
    case "fields": return fields(value.fields);
    case "create": return fields(value.fields) && optionalText(value.client);
    case "sprint": return value.sprint === null || positiveId(value.sprint);
    case "estimate": return typeof value.field === "string" && /^customfield_\d+$/.test(value.field) &&
      (value.value === null || (typeof value.value === "number" && Number.isFinite(value.value) && value.value >= 0));
    case "status": return typeof value.status === "string";
    case "watcher": return typeof value.id === "string" && typeof value.add === "boolean";
    case "attachment.add": return typeof value.id === "string" && typeof value.name === "string";
    case "attachment.delete": case "comment.delete": return typeof value.id === "string";
    case "rank": return optionalText(value.after) && optionalText(value.before);
    case "delete": return true;
    case "comment": return typeof value.ref === "string" && document(value.body) && optionalText(value.parentId) && optionalText(value.client);
    case "comment.edit": return typeof value.id === "string" && document(value.body);
    case "link": return typeof value.target === "string" && typeof value.kind === "string" && (value.remove === undefined || typeof value.remove === "boolean");
    case "weblink": return typeof value.url === "string" && typeof value.title === "string" && (value.remove === undefined || typeof value.remove === "boolean");
    default: return false;
  }
}
export const isWriteOps = (value: unknown): value is Op[] => Array.isArray(value) && value.length <= 1000 && value.every(op) && value.filter(op => op.op === "create").length <= 1 &&
  !value.some((op, index) => op.op === "create" && index !== 0);
