import { useState, type ReactNode } from 'react';
import { keyIs } from '../Help/keys.js';
import type { HoverBind } from '../HoverCard/index.js';
import { Icon } from '../Icon/index.js';
import { Tip } from '../Tip/index.js';

export type SendMode = 'ask' | 'act';

/** Each line keeps its own draft per way of sending while the tab is open (Main `lvDrafts`, keyed line|mode), so
 * leaving a line and coming back finds what was typed. */
const drafts = new Map<string, string>();

export type LineComposerProps = {
  /** The line's id (`projectId/sessionId`): the drafts' key. */
  lineId: string;
  name: string;
  mode: SendMode;
  onMode(mode: SendMode): void;
  /** 直接干预 is drawn off (A37) and cannot be picked. */
  actOff: boolean;
  /** 直接干预 is drawn off by its class only for an ended line (Main lvView `actCls`). */
  ended: boolean;
  /** Nothing can be sent before the line's read lands, for a branched line and after a failed read (SPEC-6). */
  canSend: boolean;
  /** This way's send is in flight: its button is off until the Host answers (M1). */
  sending: boolean;
  foot: string;
  bind(mode: SendMode): HoverBind;
  card: ReactNode;
  /** Resolves when the Host took it (the draft is cleared then); a failure keeps the words (SPEC-9). */
  onSend(mode: SendMode, text: string): Promise<void>;
};

/** The line's composer (`div.composer`, Main:1320-1366): 问一问（只读） or 直接干预, the draft and 发送. SPEC-18: what is
 * sent here carries no quote, so the main draft's quotes are not shown. */
export function LineComposer({ lineId, name, mode, onMode, actOff, ended, canSend, sending, foot, bind, card, onSend }: LineComposerProps) {
  const key = lineId + '|' + mode;
  const [, redraw] = useState(0);
  const draft = drafts.get(key) ?? '';
  const ask = mode === 'ask';
  const text = draft.trim();
  const off = !canSend || text === '' || sending;
  const write = (value: string) => {
    drafts.set(key, value);
    redraw((n) => n + 1);
  };
  const send = () => {
    if (off) return;
    onSend(mode, text).then(() => write(''), () => undefined);
  };
  const label = ask ? '开只读副本来问' : '发出直接干预';
  return (
    <div className="composer">
      <div className="lv-mode-row">
        <div className="mode" role="radiogroup" aria-label={'怎么发给 ' + name}>
          <button className={'mode-btn lv-mb' + (ask ? ' is-on' : '')} type="button" role="radio" aria-checked={ask}
            onClick={() => onMode('ask')} {...bind('ask')}>
            <Icon name="ask" size="sm" />问一问（只读）
          </button>
          <button className={'mode-btn lv-mb' + (ask ? '' : ' is-on') + (ended ? ' is-off' : '')} type="button" role="radio"
            aria-checked={!ask} aria-disabled={actOff} onClick={() => { if (!actOff) onMode('act'); }} {...bind('act')}>
            <Icon name="intervene" size="sm" />直接干预
          </button>
        </div>
        {card}
      </div>
      <label className="sr-only" htmlFor="lv-input">{ask ? '问一问 ' + name + '（只读副本回答）' : '直接干预 ' + name}</label>
      <textarea id="lv-input" rows={2} placeholder={ask ? '问点什么…' : '要它改什么…'} value={draft}
        onChange={(event) => write(event.target.value)}
        onKeyDown={(event) => { if (keyIs('send', event.nativeEvent)) { event.preventDefault(); send(); } }} />
      <div className="composer-foot">
        <span className="to">Ctrl / ⌘ + Enter 发送，Enter 换行</span>
        <span className="to">{foot}</span>
        <Tip text={label} keys="send">
          <button className={'send' + (off ? ' is-off' : '')} type="button" onClick={send} aria-label={label} aria-disabled={off}>
            <Icon name="send" size="sm" />
          </button>
        </Tip>
      </div>
    </div>
  );
}
