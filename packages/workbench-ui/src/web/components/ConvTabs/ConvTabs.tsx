import type { MoreGroup } from '../MoreMenu/index.js';
import { Tabs } from '../Tabs/index.js';

export type ConvView = 'chat' | 'trace';

const VIEWS = [{ value: 'chat' as const, label: '对话' }, { value: 'trace' as const, label: '轨迹' }];

/** 对话 / 轨迹 in a page head; the label names the list (对话视图 on Main, 工作记录视图 on Chain). */
export function ConvTabs({ value, onChange, label }: { value: ConvView; onChange(value: ConvView): void; label: string }) {
  return <Tabs label={label} value={value} onChange={onChange} options={VIEWS} />;
}

/** The two views as the head's … rows (polish 121-178 rule 4). */
export function convMoreGroup(label: string, value: ConvView, onChange: (value: ConvView) => void): MoreGroup {
  return { label, rows: VIEWS.map((view) => ({ label: view.label, checked: view.value === value, onSelect: () => onChange(view.value) })) };
}
