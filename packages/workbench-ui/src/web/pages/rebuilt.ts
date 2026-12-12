/**
 * The one table of the pages, keyed by route: every route of `WORKBENCH_PAGES` has its new page (the type makes a
 * missing one a compile error). Each entry loads the page's own bundle chunk on first visit; `routes.tsx` wraps them
 * in `lazy` behind the Host gate. Plain data (no JSX).
 */
import type { ComponentType } from 'react';
import type { WorkbenchPage } from '@dsh-workbench/workbench-contracts/host-http';

type PageChunk = () => Promise<{ default: ComponentType }>;

/** Main, 任务图 and 架构图 share one page (layout 121-176): the two maps are big panes beside the conversation, so
 * the three routes load the same component and the conversation stays mounted between them (`workbench.tsx`). */
const workbench: PageChunk = async () => ({ default: (await import('./workbench.js')).Workbench });

export const REBUILT_PAGES: Record<WorkbenchPage['route'], PageChunk> = {
  main: workbench,
  tasks: workbench,
  plan: async () => ({ default: (await import('./Plan/PlanPage.js')).PlanPage }),
  decide: async () => ({ default: (await import('./Decide/DecidePage.js')).DecidePage }),
  settings: async () => ({ default: (await import('./Settings/SettingsPage.js')).SettingsPage }),
  done: async () => ({ default: (await import('./Done/DonePage.js')).DonePage }),
  member: async () => ({ default: (await import('./Member/MemberPage.js')).MemberPage }),
  chain: async () => ({ default: (await import('./Chain/ChainPage.js')).ChainPage }),
  goals: async () => ({ default: (await import('./Goals/GoalsPage.js')).GoalsPage }),
  architecture: workbench,
};
