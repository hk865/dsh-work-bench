import { autoUpdate, flip, offset, shift, size, useFloating, type Placement } from '@floating-ui/react-dom';
import { useState, type CSSProperties, type ReactNode } from 'react';
import type { CardBox } from '../../maps/positions.js';
import { px, useUiScale } from '../AppShell/index.js';
import { FLOAT_EDGE, FLOAT_GAP } from './float.js';

/** The side a card opens on first; flip tries the others in this order when it does not fit there. */
export type CardSide = 'below' | 'above' | 'below-end' | 'beside';

const FIRST: Record<CardSide, Placement> = { below: 'bottom-start', above: 'top-start', 'below-end': 'bottom-end', beside: 'right-start' };
const THEN: Record<CardSide, Placement[]> = {
  below: ['top-start'], above: ['bottom-start'], 'below-end': ['top-end'], beside: ['left-start', 'bottom-start', 'top-start'],
};

export type FloatingCardProps = {
  /** Where the hovered thing is in the card's own containing box (13px design px); null: that whole box (a rail row,
   * a line view's fact or controls). */
  at: CardBox | null;
  /** The hovered element itself, when the owner holds it (the track's bars, the calendar's cells): no anchor is drawn
   * and `at` is not used. */
  anchor?: Element | null | undefined;
  side: CardSide;
  /** The box the card stays inside: the closest element around the anchor this selector matches; none: the page. */
  within?: string | undefined;
  /** As wide as the anchor (a rail row's card). */
  fit?: boolean | undefined;
  className: string;
  /** A popover the person works in (the map legend: `dialog`, named by `label`); else a hover card (`tooltip`). */
  role?: 'tooltip' | 'dialog' | undefined;
  label?: string | undefined;
  children: ReactNode;
};

/**
 * A hover card placed by Floating UI (polish 121-178 rule 5). The owner draws it where its old absolute card was; a
 * hidden anchor marks the hovered thing there, and the card itself is `fixed`, so a scrolling box or a canvas that
 * clips does not cut it. It opens on `side` of the anchor, else on the next side that fits (never over the anchor),
 * is pushed back inside `within`, keeps its CSS width, and its height is capped to the room on its side (what does not
 * fit is cut: a hover card takes no pointer, so it cannot scroll; a popover scrolls). The place follows scrolls and
 * resizes while the card is shown.
 */
export function FloatingCard({ at, anchor: given, side, within, fit = false, className, role = 'tooltip', label, children }: FloatingCardProps) {
  const scale = useUiScale();
  const [own, setOwn] = useState<HTMLElement | null>(null);
  const anchor = given === undefined ? own : given;
  const box = within === undefined ? null : anchor?.closest(within) ?? null;
  const bounds = { ...(box === null ? {} : { boundary: box }), padding: FLOAT_EDGE * scale };
  const { refs, floatingStyles } = useFloating({
    strategy: 'fixed', placement: FIRST[side], elements: { reference: anchor }, whileElementsMounted: autoUpdate,
    middleware: [
      offset(FLOAT_GAP * scale),
      flip({ ...bounds, fallbackPlacements: THEN[side] }),
      shift(bounds),
      size({
        ...bounds,
        apply({ availableHeight, rects, elements }) {
          elements.floating.style.maxHeight = String(Math.max(0, Math.floor(availableHeight))) + 'px';
          if (fit) elements.floating.style.width = String(rects.reference.width) + 'px';
        },
      }),
    ],
  });
  const place: CSSProperties = at === null ? { inset: 0 }
    : { left: px(at.x, scale), top: px(at.y, scale), width: px(at.w, scale), height: px(at.h, scale) };
  return (
    <>
      {given === undefined ? <span className="hc-at" style={place} ref={setOwn} aria-hidden="true"></span> : null}
      <div className={className} style={floatingStyles} ref={refs.setFloating} role={role} aria-label={label}>{children}</div>
    </>
  );
}
