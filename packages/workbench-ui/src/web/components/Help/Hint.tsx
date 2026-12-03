import { useHintsSeen } from '../AppShell/prefs.js';
import { HINTS, type HintId } from './hints.js';
import './help.css';

const CONTROLS = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** Where the focus goes from 知道了 as the line goes (review E5): the next control after it in its part of the page
 * (the centre or the panel), where Tab would have gone; with none there that takes it, the part's open view (the
 * selected tab: 轨迹, 工作记录). A control not drawn does not take the focus, so the next one is tried. */
function handOn(line: HTMLElement): void {
  const part = line.closest('main, aside')!;
  const after = [...part.querySelectorAll<HTMLElement>(CONTROLS)]
    .filter((control) => !line.contains(control) && (line.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
  for (const to of [...after, ...part.querySelectorAll<HTMLElement>('[role="tab"][aria-selected="true"]')]) {
    to.focus();
    if (document.activeElement === to) return;
  }
}

/**
 * A page's teaching line (`hints.ts`): its words and 知道了, which puts it away in this browser and hands the focus on;
 * the ? table lists the ones put away and brings them back. `className`: the place's own look (`pnote`, the Goals
 * label's `gx-hint`).
 */
export function Hint({ id, className = 'pnote' }: { id: HintId; className?: string | undefined }) {
  const [seen, setSeen] = useHintsSeen();
  if (seen.includes(id)) return null;
  return (
    <p className={className + ' hint'}>
      <span className="hint-text">{HINTS[id].text}</span>
      <button className="btn-text hint-ok" type="button" onClick={(event) => { handOn(event.currentTarget.parentElement!); setSeen([...seen, id]); }}>
        知道了
      </button>
    </p>
  );
}
