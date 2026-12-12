import { useState, type ReactNode } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { noticesShownOf, type DecideData } from '../../view-model/decide.js';
import { ConfirmCard, useConfirmFocus, type ConfirmFocus } from '../ConfirmCard/index.js';
import { useMarkSeen } from './actions.js';

/** 全部标为已读（n 条） for the place that draws its button: Decide's 请知悉 head, or a notice card's foot on Main. */
export type SeenAllModel = {
  label: string;
  /** The files the shown notices can still recover (the confirm card's sentence). */
  recoverable: number;
  busy: boolean;
  /** The last write's failure sentence. */
  failed: string | null;
  /** The confirm card is open (`SeenAllConfirm`). */
  asking: boolean;
  /** Its `openerRef` goes on the button: 取消 and Esc give the focus back to it. */
  focus: ConfirmFocus;
  /** The button's click: marks at once, or first asks while a shown notice can still recover files. */
  start(event?: { currentTarget: EventTarget | null }): void;
  go(): void;
  keep(): void;
};

/**
 * 全部标为已读（n 条） (polish 121-178): one write with the last page's token marks every notice the page shows (the
 * Host marks up to a position). While a shown notice can still recover files it asks first, on Decide and on Main
 * alike (Decide spec §4: the recovery entry goes with them; lead ruling W3). `onDone` hears the write's failure
 * sentence, or null; null when no notice is shown.
 */
export function useSeenAll(data: DecideData | null, scope: CoreScope, onDone: (failed: string | null) => void): SeenAllModel | null {
  const seen = useMarkSeen();
  const focus = useConfirmFocus();
  const [asking, setAsking] = useState(false);
  const shown = data === null ? null : noticesShownOf(data);
  if (data === null || shown === null) return null;
  const markAll = () => {
    void seen.run({ scope, displayToken: shown.window?.displayToken ?? null, seenThrough: shown.window?.seenThrough ?? null,
      workspaceRevision: data.workspaceRevision }).then((done) => {
      setAsking(false);
      onDone(done.ok ? null : done.error.message);
    });
  };
  return {
    label: '全部标为已读（' + String(shown.n) + ' 条）', recoverable: shown.recoverable, busy: seen.busy, failed: seen.failed,
    asking, focus, go: markAll, keep: () => setAsking(false),
    start: (event) => {
      if (shown.recoverable === 0) { markAll(); return; }
      focus.opened(event); seen.reset(); setAsking(true);
    },
  };
}

/** The card 全部标为已读 asks with (the same card and words on both pages); `children` is the failure line. */
export function SeenAllConfirm({ model, children }: { model: SeenAllModel; children?: ReactNode }) {
  return (
    <ConfirmCard label="确认全部标为已读" focus={model.focus} escape={!model.busy}
      lines={['还有 ' + String(model.recoverable) + ' 个文件没恢复，标为已读后这里就看不到恢复入口了。']}
      keep={{ label: '取消', disabled: model.busy }} go={{ label: '全部标为已读', busy: model.busy }}
      onKeep={model.keep} onGo={model.go}>{children}</ConfirmCard>
  );
}
