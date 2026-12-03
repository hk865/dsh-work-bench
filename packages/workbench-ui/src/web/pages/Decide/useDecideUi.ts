import { useCallback, useRef, useState } from 'react';
import type { AnswerReplay } from '../../components/DecisionCard/index.js';
import type { MapPin } from '../../components/MapThumb/index.js';
import type { StepForm, StepKey } from './step-view.js';

/** One card's own inputs (HANDOFF 4124-4131): they stay with the card across switches and go when it is answered. */
export type CardEdit = { pick?: string | null; note?: string; annotations?: Readonly<Record<string, string>>; annotOpen?: boolean };

export type OpenStep = { key: StepKey; for: string; form: StepForm; recover: { itemNo: number; path: string; source: string } | null };

/** The right panel's own view of the map (Decide:1264-1266 data keys): which tab, Goal and node, the lit conflict. */
export type MapUi = {
  /** null: the navigation's selected Goal. */
  goal: string | null;
  sel: string | null;
  asel: string | null;
  /** Files a conflict card lit (both Goals change them), and the card that lit them. */
  conf: { for: string; files: string[] } | null;
  scope: 'work' | 'all';
  view: 'tree' | 'outline';
  aview: 'tree' | 'outline';
  q: string;
  aq: string;
  legend: boolean;
  open: Readonly<Record<string, boolean>>;
  aopen: Readonly<Record<string, boolean>>;
  fold: Readonly<Record<string, boolean>>;
  /** The hovered node (its card) and the detail's hovered relation (its line). */
  hover: string | null;
  relHover: string | null;
  /** At most three pinned nodes of the two maps (双击 or 固定). */
  pins: readonly MapPin[];
  /** 进入这一层: the level each map shows (null: the whole tree). */
  drill: string | null;
  aroot: string | null;
};

export type DecideUi = {
  /** 稍后处理: no card is shown until a row is picked. */
  cardClosed: boolean;
  facts: boolean;
  edits: Readonly<Record<string, CardEdit>>;
  busy: Readonly<Record<string, boolean>>;
  fail: Readonly<Record<string, string>>;
  step: OpenStep | null;
  /** 问秘书: the card the composer is about, its draft and the send's state. */
  ask: string | null;
  draft: string;
  askBusy: boolean;
  askFail: { key: string; text: string } | null;
  /** Ruling 17: the questions and answers under a row live in this page only. */
  talk: Readonly<Record<string, ReadonlyArray<{ who: 'you' | 'sec'; text: string }>>>;
  /** An answer the Host took but did not record applying; only this page can replay it (src/ui/README.md:77). */
  retry: { cardKey: string; state: 'application_not_recorded' | 'awaiting_resume'; replay: AnswerReplay } | null;
  /** An approved release card waits for the 已处理 read to offer 以后这类都这样吗. */
  ruleAsk: string | null;
  /** The cards whose 看答复 was clicked. */
  answers: readonly string[];
  map: MapUi;
};

const FRESH_MAP: MapUi = {
  goal: null, sel: null, asel: null, conf: null, scope: 'work', view: 'tree', aview: 'tree', q: '', aq: '',
  legend: false, open: {}, aopen: {}, fold: {}, hover: null, relHover: null, pins: [], drill: null, aroot: null,
};

const FRESH: DecideUi = {
  cardClosed: false, facts: false, edits: {}, busy: {}, fail: {}, step: null, ask: null, draft: '', askBusy: false,
  askFail: null, talk: {}, retry: null, ruleAsk: null, answers: [], map: FRESH_MAP,
};

/** The page's state, with a ref that async handlers read after their write (the boards' `this.state`). */
export function useDecideUi() {
  const [ui, setUi] = useState<DecideUi>(FRESH);
  const ref = useRef(ui);
  ref.current = ui;
  const set = useCallback((patch: Partial<DecideUi> | ((was: DecideUi) => Partial<DecideUi>)) => {
    setUi((was) => {
      const next = { ...was, ...(typeof patch === 'function' ? patch(was) : patch) };
      ref.current = next;
      return next;
    });
  }, []);
  return { ui, ref, set };
}

export type UiStore = ReturnType<typeof useDecideUi>;

export const editOf = (ui: DecideUi, key: string): CardEdit => ui.edits[key] ?? {};
export const withEdit = (ui: DecideUi, key: string, patch: CardEdit) => ({ edits: { ...ui.edits, [key]: { ...editOf(ui, key), ...patch } } });
export const withoutEdit = (ui: DecideUi, key: string) => ({ edits: { ...ui.edits, [key]: {} } });
export const withBusy = (ui: DecideUi, key: string, on: boolean) => ({ busy: { ...ui.busy, [key]: on } });
export const withFail = (ui: DecideUi, key: string, text: string) => ({ fail: { ...ui.fail, [key]: text } });
