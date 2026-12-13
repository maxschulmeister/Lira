import { Icon, PriorityIcon, StatusIcon } from "../../components/icons";
import type { Bucket, Grouping } from "@lira/shared/view-model";

/** A group's icon wherever a group is named (column heading, hidden columns, Group ordering): its status, its priority, a milestone's
 *  diamond, else the layers glyph. */
export function GroupIcon({ bucket, by }: { bucket: Pick<Bucket, "name" | "status"> & { id?: string }; by: Grouping }) {
  if (bucket.status) return <StatusIcon status={bucket.status} />;
  if (by === "priority") return <PriorityIcon name={bucket.name} />;
  if (by === "sprint") return <Icon name={bucket.id === "$none" ? "cycle-none" : "cycle"} />;
  if (by === "milestone") return <Icon name="milestone" />;
  return <Icon name="layers" />;
}
