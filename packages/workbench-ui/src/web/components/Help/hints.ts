/**
 * The lines that teach how a page reads (polish 121-178 “教用法放在空状态里”): each was a standing note; now it is one
 * line with 知道了, gone once dismissed (this browser remembers it) and back from the ? table. Written down once, so the
 * table can name every dismissed one.
 */
export const HINTS = {
  'plan-trace': { where: '计划 · 轨迹', text: '原始记录，按时间排列。编号和枚举只出现在这里。' },
  'chain-trace': { where: '执行链 · 轨迹', text: '原始记录，按时间排列。点一行看完整记录。' },
  'member-trace': { where: '成员 · 轨迹', text: '这条工作线的原始记录，按时间排列。编号和枚举只出现在这里；点编号看原始内容。' },
  'member-record': { where: '成员 · 工作记录', text: '这条工作线的工作记录。派生的咨询和临时分支只读：不改文件，也不打扰正在进行的工作。' },
  'goal-order': { where: '目标顺序', text: '排在前面的先改共享的文件、先开工；悬停一行可以调整' },
} as const satisfies Record<string, { where: string; text: string }>;

export type HintId = keyof typeof HINTS;
