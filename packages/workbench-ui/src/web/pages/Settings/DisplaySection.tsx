import { FONT_SIZES, READ_DEFAULT, useFontSize, useSize } from '../../components/AppShell/index.js';
import { ModeSwitch } from '../../components/ModeSwitch/index.js';
import { BlockHead, Section, withDefault } from './parts.js';

/** How many Chinese characters a line of the reading column holds: its text runs 2rem inside each edge (kit `.col`), in
 * 0.875rem type (`.prose`), and a Chinese character is as wide as the type, 14 of the design's px. */
const charsOf = (width: number) => Math.floor((width - 64) / 14);

/**
 * 显示 (layout 121-176): the 字号, 13 (the designed size) down to 10, and the reading column's width (polish 121-178
 * 第 5 包: its edges on the centre pages set it; here it is said and taken back to 40rem). Both are this browser's own
 * preferences (prefs.ts, like the theme): nothing is sent to the Host, there is no 保存, and every page follows at once
 * — text, line heights, spacing, buttons, the panels' widths and the maps shrink together.
 */
export function DisplaySection() {
  const [size, setSize] = useFontSize();
  const [read, setRead] = useSize('read');
  const width = read ?? READ_DEFAULT;
  return (
    <Section id="g-disp" title="显示" lead="只记在这个浏览器里，换页不变，不用保存。">
      <div className="blk">
        <BlockHead name="字号" scope="这个浏览器" />
        <ModeSwitch inline label="字号" value={String(size)}
          onChange={(next) => setSize(FONT_SIZES.find((option) => String(option) === next) ?? 13)}
          options={FONT_SIZES.map((option) => ({ value: String(option), label: withDefault(String(option) + 'px', option === 13) }))} />
        <p className="blk-desc">调小时字、行高、间距、按钮和栏宽一起按比例缩小，一屏放下更多；改了马上生效。</p>
      </div>
      <div className="blk">
        <BlockHead name="正文宽度" scope="这个浏览器" />
        <div className="blk-foot">
          <span>{withDefault('设为 ' + String(Math.round(width / 1.6) / 10) + 'rem，一行最多约 ' + String(charsOf(width)) + ' 个字', read === null)}</span>
          <button className={'btn btn-sm' + (read === null ? ' is-off' : '')} type="button" aria-disabled={read === null}
            onClick={() => setRead(null)}>恢复默认</button>
        </div>
        <p className="blk-desc">主对话这些中栏页共用。拖正文两侧的边调整，选中后左右方向键每次 1rem，双击边恢复。</p>
      </div>
    </Section>
  );
}
