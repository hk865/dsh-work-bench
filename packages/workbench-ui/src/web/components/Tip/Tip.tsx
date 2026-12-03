import { autoUpdate, flip, offset, shift, useFloating, type Placement } from '@floating-ui/react-dom';
import {
  cloneElement, useCallback, useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent,
  type ReactElement, type Ref,
} from 'react';
import { useUiScale } from '../AppShell/prefs.js';
import { ariaKeysOf, keysText, type KeyId } from '../Help/keys.js';
import { FLOAT_EDGE, FLOAT_GAP } from '../HoverCard/float.js';
import './tip.css';

/** How long the pointer rests on a control before its hint shows; the keyboard focus shows it at once. */
const WAIT = 400;

/** Under the control (a bar's buttons), or beside it (a strip's icons); flip turns it over where there is no room. */
export type TipSide = 'below' | 'beside';
const FIRST: Record<TipSide, Placement> = { below: 'bottom', beside: 'right' };
const THEN: Record<TipSide, Placement[]> = { below: ['top', 'left', 'right'], beside: ['left', 'bottom', 'top'] };

/** What `Tip` puts on its control; a component used as the control passes them on to its element. */
export type TipAnchorProps = {
  ref?: ((element: HTMLElement | null) => void) | undefined;
  onMouseEnter?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  onMouseLeave?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  onFocus?: ((event: FocusEvent<HTMLElement>) => void) | undefined;
  onBlur?: ((event: FocusEvent<HTMLElement>) => void) | undefined;
  onPointerDown?: ((event: PointerEvent<HTMLElement>) => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent<HTMLElement>) => void) | undefined;
  'aria-label'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-keyshortcuts'?: string | undefined;
};

const passRef = (ref: Ref<HTMLElement> | undefined, element: HTMLElement | null) => {
  if (typeof ref === 'function') ref(element);
  else if (ref) ref.current = element;
};

export type TipProps = {
  /** The control's name and what it does, one short line. */
  text: string;
  /** The shortcut that does the same: its keys follow the text, and the control gets `aria-keyshortcuts`. */
  keys?: KeyId | undefined;
  side?: TipSide | undefined;
  /** One control (an element, or a component that passes `TipAnchorProps` on to its element). */
  children: ReactElement<TipAnchorProps>;
};

/**
 * The hint of an icon control (polish 121-178 “提示条”, in place of the browser's own title): it shows after the
 * pointer rests a moment, at once when the keyboard focus lands (not when a click does), and goes on leave, blur, a
 * press and Esc. Floating UI places it beside the control, never over it, inside the window. It takes no pointer.
 */
export function Tip({ text, keys, side = 'below', children }: TipProps) {
  const scale = useUiScale();
  const [open, setOpen] = useState(false);
  const wait = useRef<number | undefined>(undefined);
  /* a press focuses the control too: that focus is the pointer's, not the keyboard's */
  const pressed = useRef(false);
  const id = useId();
  const { refs, floatingStyles } = useFloating({
    open, strategy: 'fixed', placement: FIRST[side], whileElementsMounted: autoUpdate,
    middleware: [offset(FLOAT_GAP * scale), flip({ fallbackPlacements: THEN[side], padding: FLOAT_EDGE * scale }), shift({ padding: FLOAT_EDGE * scale })],
  });
  useEffect(() => () => window.clearTimeout(wait.current), []);
  /* the control's own ref may be an object (a menu's trigger): it still gets the element */
  const own = children.props as Omit<TipAnchorProps, 'ref'> & { ref?: Ref<HTMLElement> | undefined };
  const ownRef = own.ref;
  const setReference = refs.setReference;
  const ref = useCallback((element: HTMLElement | null) => {
    setReference(element);
    passRef(ownRef, element);
  }, [setReference, ownRef]);
  const show = (now: boolean) => {
    window.clearTimeout(wait.current);
    if (now) setOpen(true);
    else wait.current = window.setTimeout(() => setOpen(true), WAIT);
  };
  const hide = () => {
    window.clearTimeout(wait.current);
    setOpen(false);
  };
  const aria = keys === undefined ? '' : ariaKeysOf(keys);
  const anchor: TipAnchorProps = {
    ref,
    onMouseEnter: (event) => { own.onMouseEnter?.(event); show(false); },
    onMouseLeave: (event) => { own.onMouseLeave?.(event); hide(); },
    onFocus: (event) => { own.onFocus?.(event); if (!pressed.current) show(true); },
    onBlur: (event) => { own.onBlur?.(event); pressed.current = false; hide(); },
    onPointerDown: (event) => { own.onPointerDown?.(event); pressed.current = true; hide(); },
    onKeyDown: (event) => { own.onKeyDown?.(event); if (event.key === 'Escape') hide(); },
    ...(aria === '' ? {} : { 'aria-keyshortcuts': aria }),
    /* the name already says it when the hint is the name */
    ...(open && text !== own['aria-label'] ? { 'aria-describedby': id } : {}),
  };
  return (
    <>
      {cloneElement(children, anchor)}
      {open ? (
        <span id={id} className="tip" role="tooltip" ref={refs.setFloating} style={floatingStyles}>
          {text}
          {keys === undefined ? null : <span className="tip-keys">{keysText(keys)}</span>}
        </span>
      ) : null}
    </>
  );
}
