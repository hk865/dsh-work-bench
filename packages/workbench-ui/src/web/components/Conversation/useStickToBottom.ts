import { useLayoutEffect, useRef, useState } from 'react';

/** How close to the end still counts as “at the bottom” (one wheel notch of slack). */
const SLACK = 24;

/**
 * Lead ruling 16, the conversation's scrolling: a conversation opens at its end; while the person stays at the end,
 * new messages keep it there; once they scroll up to read, nothing moves under them. Put the returned ref on the
 * scrolling column. `content` changes when rows are added (their count, or the last row's key); `start` changes when
 * a different conversation is shown (the Goal, the line), which opens it at its end again.
 */
export function useStickToBottom<T extends HTMLElement>(content: unknown, start?: unknown) {
  const [box, setBox] = useState<T | null>(null);
  const atEnd = useRef(true);
  const shown = useRef(start);
  if (shown.current !== start) {
    shown.current = start;
    atEnd.current = true;
  }
  useLayoutEffect(() => {
    if (box === null) return undefined;
    const onScroll = () => {
      atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight <= SLACK;
    };
    box.addEventListener('scroll', onScroll, { passive: true });
    return () => box.removeEventListener('scroll', onScroll);
  }, [box]);
  useLayoutEffect(() => {
    if (box !== null && atEnd.current) box.scrollTop = box.scrollHeight;
  }, [box, content, start]);
  return setBox;
}
