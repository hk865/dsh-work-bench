import { Fragment, useEffect, useRef, useSyncExternalStore } from 'react';
import { useHintsSeen, useTheme } from '../AppShell/prefs.js';
import { Button } from '../Button/index.js';
import { HINTS, type HintId } from './hints.js';
import { KEY_ROWS, keyIs, keysText } from './keys.js';
import './help.css';

/* One ? table for the whole tab: the key ? and the rails' ? buttons open the same one. */
let shown = false;
const listeners = new Set<() => void>();
const setShown = (next: boolean) => {
  shown = next;
  listeners.forEach((listener) => listener());
};
const watchShown = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Opens the ? table (the rail's ? button). */
function openHelp(): void {
  setShown(true);
}

/** The ? button of the rail's foot, and of the icon strip (`strip`: its size, the hint beside it). */
export function HelpButton({ strip = false }: { strip?: boolean | undefined }) {
  return <Button kind="icon" size={strip ? 'md' : 'sm'} icon="help" aria-label="快捷键和说明" keys="help" tipSide={strip ? 'beside' : undefined}
    onClick={openHelp} />;
}

/**
 * The ? table (polish 121-178 “快捷键”, review WI-10): every shortcut from `keys.ts`, and the teaching lines put away with
 * 知道了, each with 再显示. It is not modal and covers nothing but its own box: Esc, ? or 关上 close it and the focus goes
 * back where it was.
 */
function HelpSheet({ onClose }: { onClose(): void }) {
  const box = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useHintsSeen();
  useEffect(() => {
    const was = document.activeElement;
    box.current?.focus();
    return () => { if (was instanceof HTMLElement) was.focus(); };
  }, []);
  const away = (Object.keys(HINTS) as HintId[]).filter((id) => seen.includes(id));
  return (
    <div className="help-sheet" role="dialog" aria-label="快捷键和说明" tabIndex={-1} ref={box}>
      <div className="help-head">
        <span className="help-title">快捷键</span>
        <Button kind="icon" size="sm" icon="close" aria-label="关上" onClick={onClose} />
      </div>
      <dl className="help-keys">
        {KEY_ROWS.map((row) => (
          <Fragment key={row.id}>
            <dt className="mono">{keysText(row.id)}</dt>
            <dd>{row.does}<span className="help-where">{row.where}</span></dd>
          </Fragment>
        ))}
      </dl>
      <div className="help-head"><span className="help-title">收起的说明</span></div>
      {away.length === 0 ? <p className="pnote">没有。页面上的说明点“知道了”收起以后，会列在这里。</p> : (
        <ul className="help-hints">
          {away.map((id) => (
            <li key={id}>
              <span className="help-where">{HINTS[id].where}</span>
              <span>{HINTS[id].text}</span>
              <button className="btn-text" type="button" onClick={() => setSeen(seen.filter((each) => each !== id))}>再显示</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Mounted once beside the routes: ? (not typed into a box) opens or closes the table, in this page's theme. */
export function HelpLayer() {
  const open = useSyncExternalStore(watchShown, () => shown);
  const { theme } = useTheme();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!keyIs('help', event)) return;
      event.preventDefault();
      setShown(!shown);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      setShown(false);
    };
  }, []);
  /* While the table is open, Esc closes it and nothing else: on window in the capture phase it comes before a page's
     own Esc (设置 leaves the page on one), and the focus may be anywhere. */
  useEffect(() => {
    if (!open) return;
    const esc = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setShown(false);
    };
    window.addEventListener('keydown', esc, true);
    return () => window.removeEventListener('keydown', esc, true);
  }, [open]);
  if (!open) return null;
  return (
    <div className={'kit help-layer' + (theme === 'light' ? ' t-light' : '')}>
      <HelpSheet onClose={() => setShown(false)} />
    </div>
  );
}
