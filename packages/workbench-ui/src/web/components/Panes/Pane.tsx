import type { CSSProperties, DragEvent, ReactNode, SyntheticEvent } from 'react';

export type PaneProps = {
  /** Its grid area and the sides with a pane next to them (a 1px line there). */
  cell: { area: string; left: boolean; top: boolean };
  /** 窗格 n while several panes are on screen; null with one, where the pane is the panel as it always was. */
  label: string | null;
  /** The pane a new tab opens in (marked while several are on screen). */
  focused: boolean;
  /** A tab dragged from another pane is over it. */
  dropping: boolean;
  on: {
    focus(): void;
    dragOver(event: DragEvent<HTMLElement>): void;
    dragLeave(): void;
    drop(event: DragEvent<HTMLElement>): void;
  };
  children: ReactNode;
};

/**
 * One pane (layout 121-176): a column like the panel (its tab strip, the open tab, the detail). A click or focus in it
 * (not on the strip's buttons) makes it the pane new tabs open in; a tab dragged from another pane drops here. It is the
 * same element whatever the count, so a pane folding or coming back beside it leaves it mounted (its map's view, a file
 * page's edit); a section without a name is no region, so one pane reads as the panel it always was.
 */
export function Pane({ cell, label, focused, dropping, on, children }: PaneProps) {
  const className = 'pane' + (cell.left ? ' has-l' : '') + (cell.top ? ' has-t' : '') + (focused ? ' is-focus' : '') + (dropping ? ' is-drop' : '');
  const style: CSSProperties = { gridArea: cell.area };
  const touch = (event: SyntheticEvent<HTMLElement>) => {
    if (!(event.target instanceof Element) || event.target.closest('.pt-acts') === null) on.focus();
  };
  return (
    <section className={className} style={style} aria-label={label ?? undefined} onPointerDownCapture={touch} onFocusCapture={touch}
      onDragOver={on.dragOver} onDragLeave={on.dragLeave} onDrop={on.drop}>
      {children}
    </section>
  );
}
