/**
 * The line at the top of the centre column while the page may be out of date (lead ruling 10): a reread that
 * failed over shown data (its code-table text), the stream refused for too many pages, or the stream down.
 * The choice and the three texts are the boards' (boot.ts `staleText`: error, then too many, then reconnect).
 */
import { RECONNECT_TEXT, TOO_MANY_PAGES_TEXT, pageTextOf } from '../../api/error-text.js';
import type { StreamStatus } from '../../api/change-hub.js';
import { useRereadError, useStreamStatus } from '../../api/hooks.js';

export function connectionNoteText(stream: StreamStatus, rereadError: unknown): string | null {
  if (rereadError !== null) return pageTextOf(rereadError);
  if (stream.state !== 'down') return null;
  return stream.tooMany ? TOO_MANY_PAGES_TEXT : RECONNECT_TEXT;
}

export function ConnectionNote() {
  const text = connectionNoteText(useStreamStatus(), useRereadError());
  return text === null ? null : <p className="sys-line" role="status">{text}</p>;
}
