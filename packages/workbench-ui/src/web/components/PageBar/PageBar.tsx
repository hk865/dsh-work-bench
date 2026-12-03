import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useBigPane, useCentreOff, type BigPaneState } from '../AppShell/index.js';
import { Button, buttonClass } from '../Button/index.js';
import { Icon } from '../Icon/index.js';
import { ThemeToggle } from '../ThemeToggle/index.js';
import { Tip } from '../Tip/index.js';

/** Which page the bar is on: TaskMap (`.tm-bar`), ArchOverview (`.ov-bar`), Goals and Settings (`.head`). */
export type PageBarVariant = 'tm' | 'ov' | 'gx' | 'st';

const BACK_TITLE: Record<PageBarVariant, string | undefined> = {
  tm: '回到工作台主画面', ov: undefined, gx: '回到工作台主画面', st: '回到点进来之前的页面（Esc）',
};

/** 返回工作台 (the four copies TaskMap:93, ArchOverview:123, Goals:86, Settings:107 differ only in class and title);
 * 回到对话 when the task map's or the architecture's page is the big pane 放大 or the whole page (layout 121-176). */
export function BackLink({ to, variant, toTalk = false, onClick }: { to: string; variant: PageBarVariant; toTalk?: boolean; onClick?: (() => void) | undefined }) {
  return (
    <Link className={'btn btn-sm ' + variant + '-back'} to={to} title={toTalk ? '回到主对话' : BACK_TITLE[variant]} onClick={onClick}>
      <Icon name="chevLeft" size="sm" />
      {toTalk ? '回到对话' : '返回工作台'}
    </Link>
  );
}

/** The big pane's own buttons at the bar's end (layout 121-176): 放大这个窗格 / 还原, and beside the conversation 关闭. */
function PaneButtons({ pane, back, toTalk }: { pane: BigPaneState; back: string; toTalk(): void }) {
  const maxed = pane.where !== 'pane';
  return (
    <>
      {pane.toggleMax === null ? null : (
        <Button kind="icon" size="sm" icon={maxed ? 'restore' : 'maximize'} aria-pressed={maxed} aria-label={maxed ? '还原' : '放大这个窗格'}
          title={maxed ? '还原：回到对话旁边' : '放大这个窗格：盖住对话和别的窗格'} onClick={pane.toggleMax} />
      )}
      {maxed ? null : (
        <Tip text="关闭这个窗格，回到对话">
          <Link className={buttonClass({ kind: 'icon', size: 'sm' })} to={back} aria-label="关闭大窗格" onClick={toTalk}>
            <Icon name="close" size="sm" />
          </Link>
        </Tip>
      )}
    </>
  );
}

export type PageBarProps = {
  variant: PageBarVariant;
  /** Where 返回工作台 goes (the page it came from, with its query). */
  back: string;
  title: string;
  /** The Goal's name (TaskMap, ArchOverview: real data, ruling 11) or the head's quiet words (Goals, Settings). */
  sub: string;
  /** The bar's own controls, in order (`<span className="sp" />`, switches…); the task map's and the architecture's theme button is the bar's. */
  children?: ReactNode;
};

/**
 * The bar of a page without the rail: 返回工作台, the title and the Goal or project, then the page's controls. The task
 * map's and the architecture's bar follow the big pane (layout 121-176): beside the conversation it is the pane's title
 * row (no back link; 放大这个窗格 and 关闭 at the end); 放大 or as the whole page it starts with 回到对话 (and 还原 at
 * the end while the conversation has room beside it).
 */
export function PageBar({ variant, back, title, sub, children }: PageBarProps) {
  const big = useBigPane();
  const pane = variant === 'tm' || variant === 'ov' ? big : null;
  /* 回到对话 and 关闭 land on the conversation: one folded away comes back with them */
  const [, setTalkOff] = useCentreOff('main');
  const toTalk = () => setTalkOff(false);
  const link = pane?.where === 'pane' ? null : <BackLink to={back} variant={variant} toTalk={pane !== null} onClick={pane === null ? undefined : toTalk} />;
  /* the theme button only where the rail (and its own one) is not on the page (polish 121-178: no second one) */
  const tail = pane === null ? null : <>{pane.where === 'pane' ? null : <ThemeToggle />}<PaneButtons pane={pane} back={back} toTalk={toTalk} /></>;
  const own = pane?.where === 'pane' ? ' is-pane' : '';
  if (variant === 'tm') {
    return <header className={'tm-bar' + own}>{link}<span className="head-title">{title}</span><span className="tm-gname" title={sub}>{sub}</span>{children}{tail}</header>;
  }
  if (variant === 'ov') {
    return <header className={'ov-bar' + own}>{link}<span className="ov-title">{title}</span><span className="ov-goal" title={sub}>{sub}</span>{children}{tail}</header>;
  }
  return <header className="head">{link}<span className="head-title">{title}</span><span className="head-sub" title={sub}>{sub}</span>{children}</header>;
}
