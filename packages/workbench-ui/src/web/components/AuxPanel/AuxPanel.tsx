import type { ReactNode } from 'react';
import { AuxTabStrip, type AuxTabStripProps } from './AuxTabStrip.js';

/**
 * The right panel's content inside `AppShell`'s `<aside class="panel">` (shared components §11): the tab strip, then
 * the open tab's body (a map, 文件, a file page, 命令, Diff) and the node detail under a map or on a node page.
 */
export function AuxPanel({ strip, children, detail }: { strip: AuxTabStripProps; children?: ReactNode; detail?: ReactNode }) {
  return (
    <>
      <AuxTabStrip {...strip} />
      {children}
      {detail}
    </>
  );
}
