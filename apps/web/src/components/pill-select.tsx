import { useState, type ComponentProps, type ComponentType, type MouseEvent, type ReactNode } from "react";
import { Button } from "./button";
import type { StatusLook } from "./icons";
import { lozengeStyle } from "./status-lozenge";
import { Text } from "./text";

type FieldMenuProps<M> = {
  menu: ComponentType<M>;
  menuProps: Omit<M, "anchor" | "close">;
};

/** A field menu's open state: the props its trigger needs and the menu itself, so any trigger look can open one. The field
 *  menu owns choices, interaction and writes; the trigger owns only its anchor. */
function useFieldMenu<M extends { anchor?: HTMLElement | null; close?: () => void }>({
  menu: FieldMenu,
  menuProps,
}: FieldMenuProps<M>) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return {
    trigger: {
      "aria-haspopup": "dialog" as const,
      "aria-expanded": !!anchor,
      onClick: (e: MouseEvent<HTMLButtonElement>) => setAnchor(anchor ? null : e.currentTarget),
    },
    // Field menus differ only in whether a missing anchor is null or undefined; it is always set here.
    menu: anchor && <FieldMenu {...({ ...menuProps, anchor, close: () => setAnchor(null) } as M)} />,
  };
}

/** A plain button that opens a field menu; its look is the caller's. */
export function FieldMenuButton<M extends { anchor?: HTMLElement | null; close?: () => void }>({
  menu,
  menuProps,
  ...props
}: FieldMenuProps<M> & Omit<ComponentProps<"button">, "onClick">) {
  const { trigger, menu: open } = useFieldMenu({ menu, menuProps });
  return (
    <>
      <button type="button" aria-haspopup={trigger["aria-haspopup"]} aria-expanded={trigger["aria-expanded"]} {...props} onClick={trigger.onClick} />
      {open}
    </>
  );
}

/**
 * A composer chip: a small secondary button, 24px, its 14px icon, then the value in mini text; with none set the field's name, muted.
 * The status chip is a lozenge instead. Named "<label>: <current>" either way.
 */
export function PropertyPill<M extends { anchor?: HTMLElement | null; close?: () => void }>({
  label,
  current,
  icon,
  lozenge,
  value,
  menu,
  menuProps,
}: {
  label: string;
  /** The value as the accessible name gives it ("Default priority", "No labels"). */
  current: string;
  icon?: ReactNode;
  /** The status the chip draws as its lozenge. */
  lozenge?: StatusLook;
  /** The chip's text: the value, or with none set (undefined) the field's name, muted. */
  value: string | undefined;
} & FieldMenuProps<M>) {
  const { trigger, menu: open } = useFieldMenu({ menu, menuProps });
  return (
    <>
      {lozenge ? (
        <button type="button" className="ui-lozenge ui-lozenge-button" style={lozengeStyle(lozenge)} aria-label={`${label}: ${current}`} title={label} {...trigger}>
          {icon}
          <span className="truncate">{value}</span>
        </button>
      ) : (
      <Button variant="secondary" size="small" icon={icon} aria-label={`${label}: ${current}`} title={label} {...trigger}>
        <Text variant="mini" color={value === undefined ? "muted" : "base"} wrap="truncate">
          {value ?? label}
        </Text>
      </Button>
      )}
      {open}
    </>
  );
}
