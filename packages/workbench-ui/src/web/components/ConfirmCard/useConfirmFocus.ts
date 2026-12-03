import { useCallback, useEffect, useMemo, useRef } from 'react';

export type ConfirmFocus = {
  /** On the control that opens the card; React hands it the new element when the control is drawn again. */
  openerRef(element: HTMLElement | null): void;
  /** Call when the card opens, with the click or key event of the opener. */
  opened(event?: { currentTarget: EventTarget | null }): void;
  /** The card was dismissed (不取消, Esc): the focus goes back to the opener. */
  kept(): void;
};

const usable = (element: HTMLElement | null): element is HTMLElement =>
  element !== null && element.isConnected && !(element instanceof HTMLButtonElement && element.disabled);

/**
 * Focus around an in-place confirm card (121-127, the TaskMap rule of 11-25): the card gives its 不取消 the focus when
 * it opens; dismissing it (不取消 or Esc) gives the focus back to the control that opened it. When that control is not
 * on the page at that moment, or is disabled while a write is in flight, the focus goes back the first time it is
 * drawn and enabled again. Confirming, or the card going away for another reason, moves no focus. No focus trap.
 */
export function useConfirmFocus(): ConfirmFocus {
  const opener = useRef<HTMLElement | null>(null);
  const owed = useRef(false);
  const giveBack = useCallback(() => {
    const element = opener.current;
    if (!owed.current || !usable(element)) return;
    owed.current = false;
    element.focus();
  }, []);
  useEffect(() => giveBack());
  return useMemo(() => ({
    openerRef: (element: HTMLElement | null) => {
      if (element === null) return;
      opener.current = element;
      giveBack();
    },
    opened: (event?: { currentTarget: EventTarget | null }) => {
      owed.current = false;
      if (event?.currentTarget instanceof HTMLElement) opener.current = event.currentTarget;
      else if (opener.current === null && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
    },
    kept: () => {
      owed.current = true;
      giveBack();
    },
  }), [giveBack]);
}
