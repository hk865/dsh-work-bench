import { Fragment } from 'react';

export type CrumbsProps = {
  /** `aria` names a button whose label is short (the folded “…” of the architecture page). */
  items: ReadonlyArray<{ label: string; current: boolean; onGo(): void; aria?: string | undefined }>;
  sep?: '/' | '›' | undefined;
  /** Extra classes on `.crumbs` (`ov-crumbs`). */
  className?: string | undefined;
};

/** The map's level path (kit.css `.crumbs`, Main.dc.html:1731-1738): every level is a button back to it. */
export function Crumbs({ items, sep = '/', className }: CrumbsProps) {
  return (
    <nav className={'crumbs' + (className ? ' ' + className : '')} aria-label="层级">
      {items.map((c, i) => (
        <Fragment key={i}>
          {i > 0 ? <span className="sep">{sep}</span> : null}
          <button className={'c' + (c.current ? ' is-on' : '')} type="button" onClick={c.onGo} aria-label={c.aria} title={c.label}>{c.label}</button>
        </Fragment>
      ))}
    </nav>
  );
}
