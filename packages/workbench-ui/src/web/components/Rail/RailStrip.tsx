import { Link } from 'react-router';
import type { RailShell, StripCount } from '../AppShell/index.js';
import { Button, buttonClass } from '../Button/index.js';
import { HelpButton } from '../Help/index.js';
import { Icon, type IconName } from '../Icon/index.js';
import { StripBadge } from '../Strip/index.js';
import { Tip } from '../Tip/index.js';
import type { RailInboxRow, RailTarget, RailView } from './rail-view.js';
import { RailRowControl } from './RailTarget.js';
import './rail-strip.css';

/** The rail's sections a strip icon opens the rail at (`data-sec` on the full rail's sections). */
export type StripSec = 'inbox' | 'goals' | 'lines';

type Badge = { text: string; warm: boolean };
type StripItem = {
  key: string;
  name: string;
  icon: IconName;
  badge: Badge | null;
  /** The icon's name when its number needs words (目标，n 个有要你决定的事); else the name and the number. */
  label?: string | undefined;
  /** The hover's words after the name. */
  tip: string;
  current: boolean;
  act: { kind: 'target'; target: RailTarget } | { kind: 'here'; onClick(): void };
};

/**
 * An inbox count on the strip: the number, `n+` when the queue said 至少 n, `?` when it could not be read; nothing at 0.
 * The words stay the rail's own (`NavInbox.decideText` / `noticeText`) in the hover.
 */
function badgeOf(n: number, text: string, warm: boolean): Badge | null {
  if (text.startsWith('至少')) return { text: String(n) + '+', warm };
  if (n > 0) return { text: String(n), warm };
  return /^\d*$/.test(text) ? null : { text: '?', warm: false };
}

const countOf = (count: StripCount | null): Badge | null => (count === null ? null : { text: String(count.n), warm: count.warm });

/** The strip's icons from the rail's own rows (layout 121-176): no read of its own. */
function itemsOf(view: RailView | null, shell: RailShell, open: (sec: StripSec) => void): StripItem[] {
  const folded = shell.folded;
  /* 需要你决定's own centre folded away: its icon brings the centre back, no second icon of the same look (lead 12-02) */
  const back: StripItem['act'] | null = folded?.page === 'decide' ? { kind: 'here', onClick: folded.restore } : null;
  const inbox = (kind: RailInboxRow['kind'], name: string, icon: IconName): StripItem => {
    const row = view?.inbox.rows.find((each) => each.kind === kind);
    const own = kind === 'decide' ? back : null;
    if (row === undefined) return { key: kind, name, icon, badge: null, tip: '', current: false, act: own ?? { kind: 'here', onClick: () => open('inbox') } };
    return {
      key: kind, name, icon, badge: badgeOf(row.n, row.count, kind === 'decide'), tip: row.count + '。' + (own === null ? row.title : '已收起，点一下恢复'),
      current: row.current, act: own ?? { kind: 'target', target: row.target },
    };
  };
  /* Goals and lines count only what waits for you (polish 121-178 第 5 包, user 12-03): the Goals with cards to decide,
     the lines waiting on you, warm; the totals are in the hover. None waiting, no count. */
  const goals = view?.goals.rows ?? [];
  const lines = view?.lines.rows ?? [];
  const goalsWaiting = goals.filter((row) => row.waits).length;
  const linesWaiting = lines.filter((row) => row.waits).length;
  return [
    ...(folded === null || back !== null ? [] : [{
      key: 'centre', name: folded.name + '已收起', icon: folded.icon, badge: countOf(folded.count), tip: '点一下恢复',
      current: false, act: { kind: 'here', onClick: folded.restore },
    } satisfies StripItem]),
    inbox('decide', '需要你决定', 'decide'),
    inbox('notice', '请知悉', 'notice'),
    { key: 'goals', name: '目标', icon: 'goal', badge: goalsWaiting > 0 ? { text: String(goalsWaiting), warm: true } : null,
      label: goalsWaiting > 0 ? '目标，' + String(goalsWaiting) + ' 个有要你决定的事' : '目标',
      tip: String(goals.length) + ' 个' + (goalsWaiting > 0 ? '，' + String(goalsWaiting) + ' 个有要你决定的事' : '') + '。点一下展开左栏',
      current: false, act: { kind: 'here', onClick: () => open('goals') } },
    { key: 'lines', name: '工作线', icon: 'lines', badge: linesWaiting > 0 ? { text: String(linesWaiting), warm: true } : null,
      label: linesWaiting > 0 ? '工作线，' + String(linesWaiting) + ' 条等你决定' : '工作线',
      tip: String(lines.length) + ' 条' + (linesWaiting > 0 ? '，' + String(linesWaiting) + ' 条等你决定' : '') + '。点一下展开左栏',
      current: false, act: { kind: 'here', onClick: () => open('lines') } },
  ];
}

/**
 * The icon strip (layout 121-176): 展开 and 隐藏 at the top; the folded centre (when it is; 需要你决定's own is that
 * icon), 需要你决定, 请知悉, 目标 and 工作线, each with its count in the corner (warm for what waits for you, grey for the
 * unread notices; the totals in the hints); ? and 设置 at the foot. The inbox icons do what their rail rows do (open the
 * first card here, or go to the page that has it); 目标 and 工作线 open the rail at their section; the folded centre comes
 * back. Every icon's name is its hint (`Tip`, beside it).
 */
export function RailStrip({ view, settingsTo, shell, open }: {
  view: RailView | null;
  settingsTo: string;
  shell: RailShell;
  open(sec: StripSec): void;
}) {
  const items = itemsOf(view, shell, open);
  return (
    <>
      <div className="strip-sec">
        <Button kind="icon" icon="rail" aria-label="展开左栏" keys="rail" tipSide="beside" onClick={() => shell.setMode('open')} />
        {/* a rail hidden already (it is the strip while the centre is folded) has nothing to hide */}
        {shell.mode === 'strip' ? (
          <Button kind="icon" icon="railHide" className="strip-hide" aria-label="隐藏左栏" title="隐藏左栏：不占地方，左边缘点一下回来"
            keys="rail" tipSide="beside" onClick={() => shell.setMode('hidden')} />
        ) : null}
      </div>
      <div className="strip-sec" role="group" aria-label="导航">
        {items.map((item) => {
          const className = buttonClass({ kind: 'icon', className: 'strip-btn' + (item.current ? ' is-on' : '') });
          const label = item.label ?? item.name + (item.badge === null ? '' : ' ' + item.badge.text);
          const tip = item.name + (item.tip === '' ? '' : '：' + item.tip);
          const content = (
            <>
              <Icon name={item.icon} />
              {item.badge !== null ? <StripBadge text={item.badge.text} warm={item.badge.warm} /> : null}
            </>
          );
          return (
            <Tip key={item.key} text={tip} side="beside">
              {item.act.kind === 'target' ? (
                <RailRowControl target={item.act.target} className={className} label={label}
                  current={item.current ? 'page' : undefined}>{content}</RailRowControl>
              ) : (
                <button className={className} type="button" aria-label={label} onClick={item.act.onClick}>{content}</button>
              )}
            </Tip>
          );
        })}
      </div>
      <div className="strip-sec strip-foot">
        <HelpButton strip />
        <Tip text="设置：工作区权限、自动化与规则、运行上限" side="beside">
          <Link className={buttonClass({ kind: 'icon', className: 'strip-btn' })} to={settingsTo} aria-label="设置"><Icon name="settings" /></Link>
        </Tip>
      </div>
    </>
  );
}
