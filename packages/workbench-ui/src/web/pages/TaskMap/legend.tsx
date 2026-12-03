import { DROPPED_READ, HOLLOW_READ, HOLLOW_ROW, SHADES_READ, SHADES_ROW, TASK_STATES, type LegendBody, type LegendRow } from '../../components/MapLegend/index.js';

const BARS: readonly LegendRow[] = [
  { sample: <span className="tl-b-key k-run r-ok"></span>, text: '一次执行' },
  { sample: <span className="tl-b-key k-check s-satisfied"></span>, text: '一轮正式检查' },
  { sample: <span className="tl-b-key k-query r-q"></span>, text: '咨询或对话' },
];
const LINE_READ = '一行是一条工作线：一个工作记录，加上中断后接着它的工作记录；不是角色，也不是人。执行者的工作线按任务开，同一行里先后的几条互不重叠，所以行数等于最多同时有几条。';
const ROW_ORDER_READ = '排序：固定的在前，然后需要你决定、失败、受阻、待核对，然后最近有活动的；按任务分组时按计划的顺序。打开视图、换分组、换时间范围、筛选或固定时排一次，看的时候不重排。“只看需要关注的”只留下这四种。';
const CURSOR_READ = '拖动轨道上的竖条（或聚焦后用方向键）：任务图显示那个时刻每个任务的状态，侧栏列出那时在进行的任务。';

/**
 * The task map page's legend by view (polish 121-178 package 3, M8/M9): the reading rules and how to use the map, which
 * used to sit on the canvas, the side and the tool row, are here. The DAG lists its docked track's bars too.
 */
export function taskMapLegendOf(view: 'dag' | 'outline' | 'lanes'): LegendBody {
  if (view === 'outline') {
    return { states: TASK_STATES, rows: [HOLLOW_ROW, SHADES_ROW], read: [
      '大纲按语义分组：目标、阶段、任务；状态是现在的，依赖在 DAG 里。', HOLLOW_READ, SHADES_READ, '已取消、已替代的任务不画，在 DAG 下面计数。',
      '悬停或用键盘聚焦一行，旁边先出信息卡；点一下在侧栏看详情。双击固定，最多 3 个。'] };
  }
  if (view === 'lanes') {
    return { states: [], rows: [...BARS,
      { sample: ['wl-c1', 'wl-c2', 'wl-c3', 'wl-c4'].map((c) => <span key={c} className={'wl-key-c ' + c}></span>), text: '收起的组：同时在做的越多越深' },
      { sample: [0, 1, 2, 3, 4].map((l) => <span key={l} className={'cal-c cal-l' + String(l)}></span>), text: '日历：活动由少到多' }],
    read: [LINE_READ, ROW_ORDER_READ, '日历每格一小时，步骤、编辑和检查次数越多越深；点一格只看那一小时。',
      '全部超过 14 天时，日历每列一周、每格一天（周一在上）：点一天看那一天的 24 小时和轨道，再点一小时只看那一小时；上面的“全部 › 日 › 时”一层层退回。',
      CURSOR_READ] };
  }
  return {
    states: TASK_STATES,
    rows: [HOLLOW_ROW, { sample: <span className="lp-ring"><span className="sq z10 s-running"></span></span>, text: '竖条时刻在进行：外面一圈' }, ...BARS],
    read: [
      '上面是起点，最下面是目标验收。一条线 = 下面的任务需要上面任务的产出，不是要等上面整个任务结束，也不是领取的条件；悬停一条线看需要的是什么。汇入同一个任务的几条线在它上方并成一束。已经由别的路径隐含的依赖线平时不画，选中或悬停它的一端时出现，详情里照样列出。',
      '没有连线不等于可以放心并行：两个任务可能改同一个文件，详情的“重叠”一行列出它们。',
      HOLLOW_READ,
      '竖条所在的时刻：方格外有圈的是那时在执行、在检查（或已交给检查、等检查开始）、已暂停或等你决定的任务，侧栏列出的就是它们；淡的是那时还不在计划里的任务。',
      '关键路径：到目标验收最长的一串没完成的依赖。未排定：没有依赖也没有验收条件的未来意图，不算起点；有了依赖或验收条件才进图。' + DROPPED_READ,
      '查找和“需要关注”标出的任务保持原色，其余变淡。',
      '悬停或用键盘聚焦一个节点，旁边先出信息卡：状态和原因、归属、负责的工作线、语义。点一下在侧栏看详情：它在当前架构里涉及哪些节点，哪些工作线执行过、咨询过或检查过它。双击固定，最多 3 个；固定的节点在侧栏里随时切回。',
      '按住空白处拖动画布；“回到当前”把选中的或正在做的节点放回视野。',
      LINE_READ, CURSOR_READ,
    ],
  };
}
