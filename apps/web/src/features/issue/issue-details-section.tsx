import type { ReactNode } from "react";
import { ExpandChevrons } from "../../components/icons";
import { PropertyTrigger } from "../../components/property-trigger";
import { Text } from "../../components/text";

/** A section of the issue's rail: a muted 12px/500 heading, 8px in, over its rows 4px apart. In the narrow layout it dissolves into
 *  its fields (index.css). */
export function IssueDetailsSection({ name, children }: { name: string; children: ReactNode }) {
  return (
    <section className="flex flex-col items-start gap-1 [&+section]:mt-6">
      <Text as="h3" variant="miniPlus" color="muted" className="mb-1.5 px-2">
        {name}
      </Text>
      {children}
    </section>
  );
}

/** One field of a section: its values in a column. The rail names the section, the narrow layout each field in a label before its value;
 *  one without a `name` (status, priority and assignee) goes without a label there. `field` places it in that layout. */
export function PropertyField({ field, name, children }: { field: string; name?: string; children: ReactNode }) {
  return (
    <div className="property-field" data-field={field}>
      {name && <span className="property-field-name">{name}</span>}
      <div className="property-field-value">{children}</div>
    </div>
  );
}

/** Linear's "Show N more" under a sidebar list (IssueDetailsComponents.ve4guUwI.js `p`): a muted DetailButton, 6px below the rows,
 *  with the expand chevrons before its label. The label is the caller's: "Show 2 more" / "Show less", "3 closed" / "Hide closed". */
export function ShowMoreToggle({ expanded, onToggle, children }: { expanded: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <div className="mt-1.5 flex max-w-fit items-center gap-1.5">
      <PropertyTrigger state="empty" aria-expanded={expanded} onClick={onToggle} data-show-more>
        <PropertyTrigger.Icon>
          <ExpandChevrons expanded={expanded} />
        </PropertyTrigger.Icon>
        <PropertyTrigger.Label>{children}</PropertyTrigger.Label>
      </PropertyTrigger>
    </div>
  );
}
