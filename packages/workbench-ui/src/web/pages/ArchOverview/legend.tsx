import { ARCH_STATES, type LegendBody, type LegendRow } from '../../components/MapLegend/index.js';
import type { ArchView } from './view.js';

const lg = (cls: string) => (
  <svg className={'ov-lg' + cls} viewBox="0 0 40 10" aria-hidden="true"><path className="ln" d="M2 5h34"></path><path d="m32 2 4 3-4 3"></path></svg>
);
const sem = (dot: string, line: string) => <>{dot ? <span className={'sem-dot ' + dot}></span> : null}<span className={'sem-line ' + line}></span></>;

/**
 * The architecture page's legend (AO:332-363; polish 121-178 package 3, M3): only what this level draws. The line kinds
 * it has (references; observed cycles and declared-only edges where there are any), the semantic samples while that
 * layer is on, and 怎么读 from the level itself — no module or path of any one project.
 */
export function archLegendOf(v: ArchView['legend']): LegendBody {
  const rows: LegendRow[] = [
    { sample: lg(''), text: '引用：指向被引用的一方' },
    ...(v.back ? [{ sample: lg(' back'), text: '观测到的循环' }] : []),
    ...(v.decl ? [{ sample: lg(' decl'), text: '声明允许，当前代码没有引用' }] : []),
    ...(v.sem ? [
      { sample: sem('ok', 'ok'), text: '联系：作数' },
      { sample: sem('none', 'inelig'), text: '联系：暂不作数' },
      { sample: sem('', 'gap'), text: '缺口：相邻两步接不上' },
      { sample: <><span className="sem-dot ok"></span><span className="sem-dot broken"></span><span className="sem-dot grey"></span><span className="sem-dot none"></span></>,
        text: '核对：对得上 · 断了 · 查不了 · 存疑' },
    ] : []),
  ];
  return { states: ARCH_STATES, rows, read: v.read };
}
