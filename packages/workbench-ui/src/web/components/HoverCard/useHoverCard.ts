import { useCallback, useState, type SyntheticEvent } from 'react';

export type HoverBind = {
  onMouseEnter(event: SyntheticEvent<HTMLElement>): void;
  onMouseLeave(): void;
  onFocus(event: SyntheticEvent<HTMLElement>): void;
  onBlur(): void;
};

/**
 * One open hover card in a list: the mouse and the keyboard focus open it the same way, leaving or blurring closes
 * it. `defaultUp`: the row's card prefers to open over the row (a rail's last rows); where there is no room on that
 * side it turns over (`FloatingCard`).
 */
export function useHoverCard() {
  const [shown, setShown] = useState<{ id: string; up: boolean } | null>(null);
  const bind = useCallback((id: string, defaultUp = false): HoverBind => {
    const open = () => setShown({ id, up: defaultUp });
    const close = () => setShown(null);
    return { onMouseEnter: open, onFocus: open, onMouseLeave: close, onBlur: close };
  }, []);
  return { openId: shown?.id ?? null, up: shown?.up ?? false, bind };
}
