import { AutonomyMenu, autonomyMoreGroup, useAutonomyMenu } from '../../components/AutonomyMenu/index.js';
import { CenterHead } from '../../components/CenterHead/index.js';
import { DensityMenu, densityMoreGroup, type Density } from '../../components/DensityMenu/index.js';
import { PanelToggle } from '../../components/PanelToggle/index.js';
import { Tabs } from '../../components/Tabs/index.js';
import { InlineText } from '../../components/Text/index.js';
import { plainOf } from '../../view-model/text.js';

export type MainHeadProps = {
  /** The shown Goal's name (`goalTitleOf`: its objective before 完成标准), drawn with its inline code and bold; 还没有目标
   * when the workspace has none; empty before the read. */
  title: string;
  goalParam: string | null;
  lock: { off: boolean; tip: string } | undefined;
  density: Density;
  onDensity(value: Density): void;
};

const CHAT_ONLY = [{ value: 'chat' as const, label: '对话' }];

/**
 * The conversation's head (Main:248-300): the Goal, 秘书（主对话）, its autonomy menu, then the view tabs, the density
 * menu and the right panel's button. The 轨迹 tab is not drawn (its data mode was never connected, ruling 9), so the
 * tab list keeps only 对话 (and … has no row for it). A narrow centre folds all but the panel button into ….
 */
export function MainHead({ title, goalParam, lock, density, onDensity }: MainHeadProps) {
  const autonomy = useAutonomyMenu('main', goalParam, lock);
  return (
    <CenterHead title={plainOf(title)} titleNode={<InlineText text={title} />} subs={[{ text: '秘书（主对话）' }]}
      secondary={<>
        {autonomy === null ? null : <AutonomyMenu {...autonomy.props} />}
        <span className="sp"></span>
        <Tabs label="对话视图" value="chat" options={CHAT_ONLY} onChange={() => undefined} />
        <DensityMenu value={density} onChange={onDensity} />
      </>}
      more={[...(autonomy === null ? [] : [autonomyMoreGroup(autonomy)]), densityMoreGroup(density, onDensity)]}>
      <PanelToggle />
    </CenterHead>
  );
}
