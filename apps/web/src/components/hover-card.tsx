import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { Popover, PopoverContext } from "react-aria-components";
import { Tooltip, useTooltip } from "./tooltip";
import { OverlayBoundary } from "./overlay-boundary";
import { isFocusReturn } from "./menu-surface";
import {
  CARD_RULES,
  choosePlacement,
  keepsCardOpen,
  safeArea,
  sideOf,
  TOOLTIP,
  type CardRules,
  type Placement,
  type Timing,
} from "./tooltip-rules";

/** The open card's rules, for its trigger, surface and zone. */
const RulesContext = createContext<CardRules>(CARD_RULES.tooltip);

/**
 * The tooltip's interactive form (Linear's `$` with `interactive`, startup-root `Rwe`): the same core as every tooltip (one open
 * at a time, Escape, close on scroll and press) with the card's own parts. It opens 550ms after the pointer comes to rest on the
 * trigger, sits flush against it, tries `top-start`, `top`, `bottom-start`, `bottom` when its placement does not fit (`Bwe`), and
 * closes the moment the pointer leaves unless it went into the card (`keepsCardOpen`). One surface for the issue, user, link and
 * pull request cards. `label` names it for tests and screen readers. `display="inline"` is Linear's `style: { display: "inline" }`
 * on a trigger inside a run of text (an Activity row's issue, `Ao`), so it wraps with the words. A card in a comment or
 * description takes `rules={CARD_RULES.document}` (Linear's document popover, `Aa`): it waits 150ms after the pointer leaves.
 * A press inside a card never closes it (`Vwe` only notes the press; `Aa` sets `disableClickAway`).
 *
 * The card is React Aria's preview popover (`Popover trigger="PreviewTrigger"`, non-modal): a `dialog` a keyboard user can Tab into
 * from its trigger, which hands focus back to the trigger as it closes. Its trigger is ours, not React Aria's `PreviewTrigger`:
 * that one forces its child into the tab order, takes Enter from a button inside, keeps a page-wide warm-up instead of Linear's
 * delay that restarts on every move, and closes by a pointer hull wider than Linear's `Jwe` strip; and our triggers wrap any
 * control in a span (a menu button with its own `aria-haspopup`, a link, plain text). So the tooltip core's store opens and closes
 * it, as it does every tooltip.
 */
export function HoverCard({
  content,
  rules = CARD_RULES.tooltip,
  placement = rules.placement as HoverCardPlacement,
  label,
  display = "inline-flex",
  timing = rules.timing,
  isDisabled = false,
  children,
}: {
  /** The card body, mounted only while the card is open. */
  content: ReactNode;
  /** Which of Linear's cards this is: its interactive tooltip (`Rwe`, the default) or a document's popover (`Aa`). */
  rules?: CardRules;
  /** `right` is the sidebar's (`h$` passes `position: "right"` to its `wZ`): beside the row, centred on it. */
  placement?: HoverCardPlacement;
  label?: string;
  /** `block` is a full-width row's trigger (the sidebar's `_$.tooltipBlock`): the row keeps its whole width. `fill` takes the
   *  room left in its flex row and lays its children out with the row's own gap (a team favorite's toggle button, `m5n`). */
  display?: "inline-flex" | "inline" | "block" | "fill";
  /** When the card opens, when the trigger says otherwise than its rules: an issue sidebar's pull request row rests 150ms. */
  timing?: Timing;
  /** No card while this holds (a favorite row while any favorite is dragged, `d5n`), and an open one closes. */
  isDisabled?: boolean;
  children: ReactNode;
}) {
  return (
    <RulesContext value={rules}>
      <Tooltip.Root timing={timing}>
        <HoverCardTrigger display={display} isDisabled={isDisabled}>
          {children}
        </HoverCardTrigger>
        <HoverCardSurface placement={placement} label={label}>
          <HoverCardZone label={label}>{content}</HoverCardZone>
        </HoverCardSurface>
      </Tooltip.Root>
    </RulesContext>
  );
}

type HoverCardPlacement = Extract<Placement, "top" | "top-start" | "bottom-start" | "left" | "right">;

/**
 * A card on an element the page already has, not one it wraps: a link in a comment or description, found by the document's one
 * pointer listener (`DocumentLinkCards`), as Linear's `linkPopovers` (`HUn`) finds the link under the pointer and opens its one
 * popover (`Aa`) against it. Mounted when the pointer comes onto `element`, it starts the open delay at once; later visits to the
 * same element start it again. The card's rules, surface and zone are `HoverCard`'s.
 */
export function ElementHoverCard({
  element,
  content,
  rules,
  label,
}: {
  element: HTMLElement;
  content: ReactNode;
  rules: CardRules;
  label?: string;
}) {
  return (
    <RulesContext value={rules}>
      <Tooltip.Root timing={rules.timing}>
        <ElementTrigger element={element} />
        <HoverCardSurface placement={rules.placement} label={label}>
          <HoverCardZone label={label}>{content}</HoverCardZone>
        </HoverCardSurface>
      </Tooltip.Root>
    </RulesContext>
  );
}

/** Points the card at `element` and reports its pointer to the store: entering opens after the rules' delay, each move restarts it
 *  when the timing says so, leaving closes after the rules' grace unless the pointer went into the card. */
function ElementTrigger({ element }: { element: HTMLElement }) {
  const { triggerRef, surfaceRef, actions } = useTooltip();
  const rules = use(RulesContext);
  const enter = useEffectEvent(() => actions.enter());
  const move = useEffectEvent(() => actions.move());
  const leave = useEffectEvent((to: EventTarget | null) => {
    if (!keepsCardOpen(inCard(surfaceRef, to) ? "card" : "elsewhere")) actions.leave(rules.leaveGraceMs);
  });
  // A trigger going away is the pointer leaving it, so the Root's close as it unmounts doesn't hold the card shut for a
  // remount (StrictMode's) that enters again.
  const release = useEffectEvent(() => actions.leave());
  useLayoutEffect(() => {
    triggerRef.current = element;
    enter();
    const onEnter = (event: PointerEvent) => event.pointerType !== "touch" && enter();
    const onMove = (event: PointerEvent) => event.pointerType !== "touch" && move();
    const onLeave = (event: PointerEvent) => event.pointerType !== "touch" && leave(event.relatedTarget);
    element.addEventListener("pointerenter", onEnter);
    element.addEventListener("pointermove", onMove);
    element.addEventListener("pointerleave", onLeave);
    return () => {
      element.removeEventListener("pointerenter", onEnter);
      element.removeEventListener("pointermove", onMove);
      element.removeEventListener("pointerleave", onLeave);
      release();
    };
  }, [element, triggerRef]);
  return null;
}

/**
 * The card's surface: React Aria's non-modal `Popover` against the trigger, flush with it (`offset` 0) and `Fwe` (12px) inside the
 * window, opened and closed by the store. Where it opens is Linear's `Bwe` (`placement` when it fits, else the first of
 * `CARD_FALLBACKS` that does), measured as it opens, as the tooltip surface does. Escape stays with the store (one press hides it
 * and goes on to the page), so React Aria's own Escape is off; its close on scroll or on focus leaving the card closes it in the
 * store. While open, the trigger is described by it.
 */
function HoverCardSurface({ placement, label, children }: { placement: Placement; label?: string; children: ReactNode }) {
  const { id, isOpen, triggerRef, surfaceRef, actions } = useTooltip();
  const rules = use(RulesContext);
  const [chosen, setChosen] = useState(placement);
  const choose = useEffectEvent(() => {
    const trigger = triggerRef.current,
      box = surfaceRef.current?.getBoundingClientRect();
    if (!trigger || !box) return;
    setChosen(
      choosePlacement({
        placements: [placement, ...rules.fallbacks],
        reference: trigger.getBoundingClientRect(),
        floating: { width: box.width, height: box.height },
        viewport: { width: innerWidth, height: innerHeight },
        offset: 0,
      }),
    );
  });
  useLayoutEffect(() => {
    if (isOpen) choose();
  }, [isOpen]);
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!isOpen || !trigger) return;
    const before = trigger.getAttribute("aria-describedby");
    trigger.setAttribute("aria-describedby", before ? `${before} ${id}` : id);
    return () => {
      if (before) trigger.setAttribute("aria-describedby", before);
      else trigger.removeAttribute("aria-describedby");
    };
  }, [isOpen, id, triggerRef]);
  return (
    // A card inside a React Aria menu or dialog trigger must not take that trigger's popover settings.
    <PopoverContext value={null}>
      <Popover
        ref={surfaceRef}
        // React Aria passes `id` through to the dialog; its props type leaves it out.
        {...({ id } as object)}
        trigger="PreviewTrigger"
        isNonModal
        isKeyboardDismissDisabled
        isOpen={isOpen}
        onOpenChange={(open) => !open && actions.close()}
        triggerRef={triggerRef}
        placement={chosen.replace("-", " ") as never}
        shouldFlip={false}
        offset={0}
        containerPadding={rules.containerPadding}
        aria-label={label}
        className="hover-card"
      >
        <OverlayBoundary label={label ?? "Card"} close={actions.close}>
          {children}
        </OverlayBoundary>
      </Popover>
    </PopoverContext>
  );
}

/** Whether `node` is inside the open card. */
const inCard = (card: RefObject<HTMLElement | null>, node: EventTarget | null) => node instanceof Node && !!card.current?.contains(node);

/** What Tab from the trigger moves to in the open card: its first control. */
const CARD_TABBABLE = 'a[href], button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** The card's trigger: a span around the caller's control. A mouse or pen rest opens the card (each move restarts the delay),
 *  keyboard focus inside opens it at once, a press closes it until the pointer has left the trigger (the store), and leaving
 *  closes it unless the pointer went into the card. Tab while the card is open moves into it (React Aria's `usePreviewTrigger`,
 *  whose card sits at the end of the page). Focus handed back, as the card or a menu the trigger opened closes, doesn't open it
 *  again. Only what happens in the trigger's own DOM counts: a menu it opened is portalled out, and its events still bubble here
 *  through React (its focus reopened the card). */
const TRIGGER_DISPLAY = {
  "inline-flex": "inline-flex min-w-0 max-w-full",
  inline: "inline",
  block: "flex w-full min-w-0",
  fill: "flex min-w-0 flex-1 items-center gap-[inherit]",
} as const;

type TriggerEvent = { currentTarget: Pick<Element, "contains">; target: EventTarget | null };
/** Whether a pointer or focus event on the trigger is its own (not from a portal'd child), so it opens or closes the card. None
 *  is while the card is disabled (a favorite row while a favorite is dragged). */
export const ownsEvent = (isDisabled: boolean, event: TriggerEvent) =>
  !isDisabled && event.target instanceof Node && event.currentTarget.contains(event.target);

function HoverCardTrigger({
  display,
  isDisabled,
  children,
}: {
  display: keyof typeof TRIGGER_DISPLAY;
  isDisabled: boolean;
  children: ReactNode;
}) {
  const { isOpen, surfaceRef, triggerRef, actions } = useTooltip();
  const rules = use(RulesContext);
  const restoring = useRef(false);
  const own = (event: TriggerEvent) => ownsEvent(isDisabled, event);
  const close = useEffectEvent(() => actions.close());
  useEffect(() => {
    if (isDisabled) close();
  }, [isDisabled]);
  useEffect(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    // React Aria's FocusScope announces the focus it gives back as the card closes; taking it here keeps it from reopening the card.
    const restore = (event: Event) => {
      if (!(event.target instanceof HTMLElement)) return;
      event.preventDefault();
      restoring.current = true;
      event.target.focus();
      restoring.current = false;
    };
    trigger.addEventListener("react-aria-focus-scope-restore", restore);
    return () => trigger.removeEventListener("react-aria-focus-scope-restore", restore);
  }, [triggerRef]);
  return (
    <span
      ref={triggerRef as RefObject<HTMLSpanElement | null>}
      className={TRIGGER_DISPLAY[display]}
      data-hover-card-trigger=""
      onPointerEnter={(event) => own(event) && event.pointerType !== "touch" && actions.enter()}
      onPointerMove={(event) => own(event) && event.pointerType !== "touch" && actions.move()}
      onPointerLeave={(event) => {
        if (!own(event)) return;
        if (event.pointerType !== "touch" && !keepsCardOpen(inCard(surfaceRef, event.relatedTarget) ? "card" : "elsewhere"))
          actions.leave(rules.leaveGraceMs);
      }}
      onPointerDown={(event) => own(event) && rules.closeOnPress && actions.close()}
      onFocus={(event) =>
        own(event) &&
        !restoring.current &&
        !isFocusReturn(event.target) &&
        event.target.matches(":focus-visible") &&
        actions.focus()
      }
      onKeyDown={(event) => {
        if (!own(event) || event.key !== "Tab" || event.shiftKey || !isOpen) return;
        const first = [...(surfaceRef.current?.querySelectorAll<HTMLElement>(CARD_TABBABLE) ?? [])].find((node) => node.getClientRects().length);
        if (!first) return;
        event.preventDefault();
        first.focus();
      }}
      onBlur={(event) => own(event) && !inCard(surfaceRef, event.relatedTarget) && actions.close()}
    >
      {children}
    </span>
  );
}

/** Linear's `Vwe` wrapper: the card's whole box with a transparent pad on its main axis (`Gwe`: the rules' `pad`, 8px on the
 *  interactive tooltip's cards, 4px on a document's), so it meets its trigger. Entering it keeps a card waiting out its leave grace.
 *  Leaving it closes the card: a document's at once, wherever the pointer went (`Aa`'s `v`); the interactive tooltip's unless the
 *  pointer went back to the trigger, or went nowhere just after a press inside (`Rwe`). Escape from inside it closes only the card. */
function HoverCardZone({ label, children }: { label?: string; children: ReactNode }) {
  const { surfaceRef, triggerRef, actions } = useTooltip();
  const rules = use(RulesContext);
  const pressedAt = useRef(-Infinity);
  // Linear's card surface (`T_`) is painted in its menu theme, so what the card holds (a view's filter chips) reads that theme's
  // tokens, as in a menu.
  return (
    <div
      className="hover-card-zone"
      style={{ "--card-pad": `${rules.pad}px` } as CSSProperties}
      onPointerDown={() => (pressedAt.current = Date.now())}
      onPointerEnter={() => actions.stay()}
      // With focus in the card, Escape is the card's: the tooltip rule (capture, on the window) hides it, and the key stops here
      // instead of going on to the page under it (the issue page's Escape left for the board).
      onKeyDown={(event) => event.key === "Escape" && event.stopPropagation()}
      onPointerLeave={(event) => {
        if (rules.leaveGraceMs > 0) return actions.leave();
        const to = event.relatedTarget;
        const where =
          to === null
            ? "nothing"
            : inCard(surfaceRef, to)
              ? "card"
              : to instanceof Node && triggerRef.current?.contains(to)
                ? "trigger"
                : "elsewhere";
        if (!keepsCardOpen(where, Date.now() - pressedAt.current)) actions.leave();
      }}
    >
      <div
        data-hover-card={label}
        data-elevation
        className="w-max max-w-[520px] rounded-lg border border-[var(--menu-line)] bg-[var(--menu)] px-2 py-[5px] text-xs text-[var(--menu-fg)] shadow-[var(--menu-shadow)]"
        style={{ minWidth: rules.minWidth || undefined }}
      >
        {children}
      </div>
      {/* `Aa` draws no safe area: its 150ms grace carries the pointer across. */}
      {rules.leaveGraceMs === 0 && <SafeArea />}
    </div>
  );
}

/** Linear's `Jwe`: 10ms after the card opens, a strip past its edge toward the trigger (`safeArea`) that counts as the card, so a
 *  pointer heading diagonally from the trigger into the card never leaves both. It goes once the pointer leaves it. */
function SafeArea() {
  const { surfaceRef, triggerRef } = useTooltip();
  const [style, setStyle] = useState<CSSProperties | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      const card = surfaceRef.current,
        trigger = triggerRef.current;
      if (!card || !trigger) return;
      const side = sideOf((card.dataset.placement ?? "top") as Placement);
      setStyle({ position: "absolute", ...safeArea(card.getBoundingClientRect(), trigger.getBoundingClientRect(), side) });
    }, TOOLTIP.safeAreaDelayMs);
    return () => clearTimeout(timer);
  }, [surfaceRef, triggerRef]);
  return style && <div aria-hidden className="hover-card-safe-area" style={style} onPointerLeave={() => setStyle(null)} />;
}

/** Linear's `TA`, the body of an issue, project or document card inside the surface's 5px 8px padding: a 6px-padded column, 6px
 *  apart, at least 220px and at most 380px wide (`Bdt.popoverContentContainer`). The surface itself is at most 520px (`T_`). */
export function CardBody({ className = "", ...props }: ComponentProps<"div">) {
  return <div className={`flex min-w-[220px] max-w-[380px] flex-col gap-1.5 p-1.5 ${className}`} {...props} />;
}

/** Linear's `Vk` (`separated`, `legacySeparation`): a card's property row under a 1px bgBorder line, 10px below it and 4px below
 *  what comes before; wrapping, 16px apart across and 8px down (`gap: 16, wrapGap: 8`). Gone when empty (`:empty`). */
export function CardProperties({ className = "", ...props }: ComponentProps<"div">) {
  return (
    <div
      className={`mt-1 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-(--card-divider) pt-2.5 empty:hidden ${className}`}
      {...props}
    />
  );
}

/** One property in a card's row (`metadataItem`): its 16px icon, then its name in mini (12px) labelBase, 6px apart. */
export function CardProperty({ icon, children, title }: { icon: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-fg" title={title} data-tip-plain="">
      <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="truncate">{children}</span>
    </span>
  );
}

/** Linear's `Ak` list in a card: the first `max`, then "Show N more" for the rest; never "Show 1 more" (`canHide`: two or more). */
export function MoreList<T>({ items, max, children }: { items: T[]; max: number; children: (shown: T[]) => ReactNode }) {
  const [all, setAll] = useState(false);
  const hidden = all ? 0 : items.length - max;
  return (
    <div className="flex flex-col gap-2.5">
      {children(hidden >= 2 ? items.slice(0, max) : items)}
      {hidden >= 2 && (
        <button type="button" className="self-center text-[13px] font-medium text-fg-3 hover:text-fg" onClick={() => setAll(true)}>
          Show {hidden} more
        </button>
      )}
    </div>
  );
}
