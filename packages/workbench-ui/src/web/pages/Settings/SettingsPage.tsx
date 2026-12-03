/**
 * The settings page (`/workbench/settings?from=&goal=`, page spec; 121-109): a whole page over the rail, with the
 * header, the four groups' nav and the groups. `from` names the page 返回工作台 and Esc go back to (old board
 * names are read too, ruling 3); `goal` decides the project. The page draws loading, its first read's failure
 * with 重试, and the line about a dropped stream or too many pages (ruling 10).
 */
import { useEffect, useRef, useState, type UIEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { uiScale, useRootFontSize, useTheme } from '../../components/AppShell/index.js';
import { PageBar } from '../../components/PageBar/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading, PageReadError } from '../../components/status/PageStates.js';
import { ThemeToggle } from '../../components/ThemeToggle/index.js';
import { settingsBackHrefOf } from '../../hrefs.js';
import { AutomationSection } from './AutomationSection.js';
import { DisplaySection } from './DisplaySection.js';
import { KnowledgeSection } from './KnowledgeSection.js';
import { LimitsSection } from './LimitsSection.js';
import { useSettingsData } from './queries.js';
import type { EditorSlot } from './RulesBlock.js';
import { WorkspaceSection } from './WorkspaceSection.js';
import './settings.css';

const GROUPS = [
  { id: 'g-ws', name: '工作区与权限' },
  { id: 'g-auto', name: '自动化与规则' },
  { id: 'g-lim', name: '运行上限' },
  { id: 'g-know', name: '架构图和注记' },
  { id: 'g-disp', name: '显示' },
] as const;

/** Which group the reader is in: the last one whose top passed 80px (at the 字号 scale) below the body's top; the
 * bottom lights the last. */
function groupInView(body: HTMLElement): string {
  const line = body.getBoundingClientRect().top + 80 * uiScale();
  let current: string = GROUPS[0].id;
  body.querySelectorAll<HTMLElement>('.sx').forEach((section) => {
    if (section.getBoundingClientRect().top <= line) current = section.id;
  });
  return body.scrollTop + body.clientHeight >= body.scrollHeight - 4 ? GROUPS[GROUPS.length - 1]!.id : current;
}

export function SettingsPage() {
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  const goalId = new URLSearchParams(search).get('goal') || null;
  const back = settingsBackHrefOf(search);
  const { theme } = useTheme();
  useRootFontSize();
  const read = useSettingsData(goalId);
  const data = read.data;
  const [navOn, setNavOn] = useState<string>(GROUPS[0].id);
  const [slot, setSlot] = useState<string | null>(null);
  const editor: EditorSlot = { slot, open: setSlot };

  /* Esc leaves the page the way 返回工作台 does; a field's own Esc stops before it gets here (备注 9). */
  useEffect(() => {
    const leave = (event: KeyboardEvent) => { if (event.key === 'Escape') void navigate(back); };
    document.addEventListener('keydown', leave);
    return () => document.removeEventListener('keydown', leave);
  }, [navigate, back]);

  /* 主对话's 调高上限 comes with `#g-lim`: the groups exist only after the first read, so scroll there and light its
     nav row once, after that first draw. */
  const anchored = useRef(false);
  useEffect(() => {
    if (anchored.current || data === null) return;
    anchored.current = true;
    if (hash === '') return;
    const target = document.getElementById(hash.slice(1));
    if (typeof target?.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
    setNavOn(hash.slice(1));
  }, [data, hash]);

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const current = groupInView(event.currentTarget);
    if (current !== navOn) setNavOn(current);
  };
  const counts: Record<string, string> = {
    'g-ws': String(data?.workspaces.length ?? 0),
    'g-auto': data?.rules ? `${String(data.rules.active.length)} 条规则` : '',
  };
  return (
    <div className={'kit st' + (theme === 'light' ? ' t-light' : '')} data-page="settings">
      <PageBar variant="st" back={back} title="设置" sub={data?.projectName ?? ''}>
        <span className="sp"></span>
        <ThemeToggle />
      </PageBar>
      <nav className="st-nav" aria-label="设置分组">
        {GROUPS.map((group) => (
          <a className={'row' + (navOn === group.id ? ' is-on' : '')} href={'#' + group.id} key={group.id} onClick={() => setNavOn(group.id)}>
            <span className="row-name">{group.name}</span>
            {group.id in counts ? <span className="row-meta">{counts[group.id]}</span> : null}
          </a>
        ))}
      </nav>
      <div className="st-body" onScroll={onScroll}>
        <div className="st-col">
          <ConnectionNote />
          {data !== null ? <>
            <WorkspaceSection rows={data.workspaces} editor={editor} />
            <AutomationSection data={data} editor={editor} onRetryRules={read.retryRules} />
            <LimitsSection data={data} onRetryLimits={read.retryLimits} />
            <KnowledgeSection data={data} onRetryGit={read.retryGit} />
          </> : read.error !== null ? <PageReadError error={read.error} onRetry={read.retry} /> : <PageLoading text="正在读设置…" />}
          {/* this browser's own setting: drawn without the Host, so it can be changed while the reads fail */}
          <DisplaySection />
        </div>
      </div>
    </div>
  );
}
