import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Button } from '../Button/index.js';
import { FullPageLink } from '../FullPageLink/index.js';
import { Icon } from '../Icon/index.js';

/** Where 回到主对话 goes: a button on a board whose centre is the main conversation (Main, Plan), else a link back to
 * what the page showed (final fix 2026-10-07: Decide's queue, Chain's and Member's page). */
export type LineBack = { kind: 'button'; onBack(): void } | { kind: 'link'; to: string };

export type LineHeadProps = {
  name: string;
  sub: string;
  back: LineBack;
  backLabel: string;
  backTip: string;
  /** 整页查看: the line's own page, Chain for a task line, else Member; '' on that page itself (no link). */
  pageTo: string;
  page: 'member' | 'chain';
  /** The 右栏 button; boards without a right panel leave it out. */
  onTogglePanel?: (() => void) | undefined;
  /** Member: its 对话 / 轨迹 tabs and 显示档位 menu, before 整页查看. */
  extra?: ReactNode;
};

const PAGE_TITLE = {
  member: '这条工作线的整页：问一问（只读）或直接干预，暂停、继续、取消，它的工作记录和改动',
  chain: '这条工作线的工作记录：每一步、检查和原始记录',
};

/** The line view's head (`header.head.lv-headbar`, Main:1030-1064). */
export function LineHead({ name, sub, back, backLabel, backTip, pageTo, page, onTogglePanel, extra }: LineHeadProps) {
  return (
    <header className="head lv-headbar">
      {back.kind === 'button' ? (
        <button className="btn-text lv-back" type="button" onClick={back.onBack} title={backTip}>
          <Icon name="chevLeft" size="sm" />{backLabel}
        </button>
      ) : (
        <Link className="btn-text lv-back" to={back.to} title={backTip}><Icon name="chevLeft" size="sm" />{backLabel}</Link>
      )}
      <span className="lv-sep" aria-hidden="true">/</span>
      <span className="head-title" title={name}>{name}</span>
      <span className="head-sub">{sub}</span>
      <span className="sp"></span>
      {extra}
      {pageTo === '' ? null : <FullPageLink to={pageTo} title={PAGE_TITLE[page]} />}
      {onTogglePanel ? (
        <Button kind="icon" size="sm" icon="panel" onClick={onTogglePanel} aria-label="显示或隐藏右栏" />
      ) : null}
    </header>
  );
}
