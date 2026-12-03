/**
 * The page's failure wording (lead ruling 8): the tables and reason matches moved unchanged from
 * the old page runtime (`boot.ts`, deleted at the switch), where they matched the owners' reason sentences.
 * Only `RouteReadError` became `RouteError` (the same class, foundation §2.4). A structured `cause` code is a
 * later backend package (ruling 23).
 */
import { ACCESS_FIXED_TEXT } from '../view-model/settings.js';
import { RouteError } from './client.js';

/** Ruling item 5: the top-bar line while the change stream is down. */
export const RECONNECT_TEXT = '连接断开，正在重连。';
/** The Host refused the stream with 429: too many pages open on it (lead ruling 7 of E3-5). */
export const TOO_MANY_PAGES_TEXT = '这台主机同时打开的页面太多，这一页暂时不自动更新；关掉别的页签后会自己接上。';

const WRITE_ERROR_TEXT: Record<string, string> = {
  revision_conflict: '这条工作线的版本已变化，请重读后再试。',
  'busy:stopping_affected_work': '有工作还在停下，等停下后再点一次。',
  unavailable: '暂时写不了，可以重试。',
  forbidden: '这次写入没有被允许。',
  invalid: '这次写入的输入无效。',
};

export function writeTextOf(error: unknown): string {
  const code = error instanceof RouteError ? error.code : '';
  const reason = error instanceof RouteError ? error.reason : '';
  return WRITE_ERROR_TEXT[code + ':' + reason] ?? WRITE_ERROR_TEXT[code] ?? '写入失败。';
}

export function archiveWriteTextOf(error: unknown): string {
  if (error instanceof RouteError) {
    if (error.code === 'busy' && error.reason.startsWith('archive_unknown_confirmation_required')) {
      return '这次执行的结果未知，刷新后在确认框里确认它已停下。';
    }
    if (error.code === 'busy' && error.reason.startsWith('archive_wait_disposal_required')) {
      return '它刚开始等回复，刷新后选怎么处理这个等待。';
    }
    if (error.code === 'invalid' && error.reason.startsWith('archive_disposal_required')) {
      return '它手上又多了没做完的任务，刷新后再选。';
    }
  }
  return writeTextOf(error);
}

/** 121-45: the node review writes' own words. A stale/conflicting fact is read
 * again before the person taps; a dropped connection leaves the outcome
 * unknown, and 再点一次 replays the same request (截图审裁定乙 7); anything else
 * keeps the one generic wording. “Reviewed elsewhere” is the page's own line. */
export function nodeWriteTextOf(error: unknown, route: 'nodes/commit' | 'nodes/rework'): string {
  if (!(error instanceof RouteError)) return '没收到结果：连接断了，不知道这次成没成。再点一次不会重复提交。';
  if (error.code === 'source_stale') return '刚变了：你看过以后文件又变了。下面已经重读，再看一遍。';
  if (error.code === 'revision_conflict') return '刚有变化，再看一遍。';
  /* Only the node commit's git refusal reads as this line: the raw git words
     travel as the error's `detail` and are the first line under it. A rework
     `unavailable` keeps the common write text and carries no `detail`. */
  if (route === 'nodes/commit' && error.code === 'unavailable') return '提交没成功：';
  return writeTextOf(error);
}

export function gateWriteTextOf(error: unknown): string {
  if (error instanceof RouteError) {
    if (error.code === 'revision_conflict') return '这道门刚变过，等页面刷新后再点一次。';
    if (error.code === 'invalid' && error.reason.includes('already satisfied')) {
      return '参谋已经记了约定，这道门已经过了。';
    }
  }
  return writeTextOf(error);
}

/** S2 (5.1-8): the control owner's English refusals in the person's words,
 * matched by substring in this order; an unknown reason falls back to the
 * generic table, so an owner rewording its text never says something wrong. */
export function controlWriteTextOf(error: unknown): string {
  if (!(error instanceof RouteError)) return writeTextOf(error);
  const { code, reason } = error;
  if (code === 'busy' && reason.includes('paused Run ended at the Host restart')) {
    return '主机重启时已暂停，这次执行已经结束；点“继续”接着做这个任务。';
  }
  if (code === 'busy' && reason.includes('Run already ended')) {
    return '这次执行已经结束，不能再暂停或取消。';
  }
  if (code === 'busy' && reason.includes('consumed the yielded wait continuation')) {
    return '让出等待的接续已经被后面的执行用掉了，不能再控制它。';
  }
  if (code === 'busy' && reason.includes('is not resumed while its Goal is not active')) {
    return '目标没在进行，先在主对话的目标栏点继续。';
  }
  if (code === 'busy' && reason.includes('already fenced by a queued cancel')) {
    return '已经请求取消，等它停下。';
  }
  if (code === 'busy' && reason.includes('already fenced by a queued pause')) {
    return '已经请求暂停，等它停下。';
  }
  if (code === 'busy' && (reason.includes('resume requires') || reason.includes('not fenced by a pause'))) {
    return '它没有停在暂停上，不能继续。';
  }
  return writeTextOf(error);
}

/** 表一 6: the Host publishes these reasons on a settings write; the page shows one
 *  fixed Chinese sentence each, never the Host's own words. */
/** Y6 (b): the not-written refusals of the three rework writes. The owner's
 * reasons are matched by substring in this order (the outcome phrase wins over
 * the generic `reconcile` one); an unknown reason falls back to `writeTextOf`. */
export function reworkWriteTextOf(error: unknown): string {
  if (!(error instanceof RouteError)) return writeTextOf(error);
  const { code, reason } = error;
  if (code === 'busy' && reason.startsWith('finalize_first:')) return '这一轮检查还没结束，等平台结束这一轮再试。';
  if (code === 'busy' && (reason.includes('resume the Goal first') || reason.includes('Goal is not active'))) {
    return '目标已暂停，先在主对话的目标栏点继续，再试。';
  }
  if (code === 'busy' && reason.includes('outcome is not known')) return '这次执行结果未知，先核对它。';
  if (code === 'busy' && reason.includes('has not ended')) return '这次执行还没结束，先停下它再试。';
  if (code === 'busy' && reason.includes('reconcile')) return '这次执行还没对完账，等平台对完再试。';
  if (code === 'busy' && reason.includes('yielded wait is paused')) return '让出的等待已暂停，先继续或取消它。';
  if (code === 'revision_conflict' && reason.includes('a TaskRequeue covers')) {
    return '这次执行已经重新入队，新的执行在接着做。';
  }
  if (code === 'revision_conflict') return '这个任务刚变过（别处又检查或重新入队了一次），等页面刷新后再看。';
  if (code === 'dependency_blocked' && reason.startsWith('round_chain_limit:')) {
    return '检查轮次已到上限，不能再重新检查；要改计划。';
  }
  if (code === 'incomplete') return '这个任务的检查链读不通（旧数据），没有自动出口；要改计划。';
  if (code === 'invalid' && reason.includes('clean PASS')) return '这一轮已经通过，不用再检查。';
  return writeTextOf(error);
}

/** Y6 (c): the plan writes' refusals (defer/cancel/restore/repair and adoption). */
export function planWriteTextOf(error: unknown): string {
  if (!(error instanceof RouteError)) return writeTextOf(error);
  const { code, reason } = error;
  if (code === 'busy' && reason === 'stopping_affected_work') return WRITE_ERROR_TEXT['busy:stopping_affected_work']!;
  if (code === 'busy' && reason.includes('still has an unfinished execution')) {
    return '这个任务还有一次执行没结束，等它停下再点一次。';
  }
  if (code === 'busy' && reason.includes('resolve the unknown outcome of run')) {
    return '有一次执行结果未知，先到“需要你决定”里核对它，再点一次。';
  }
  if (code === 'busy' && reason.includes(': reconcile run')) {
    return '有一次执行还没对完账，等平台对完再点一次。';
  }
  if (code === 'busy' && reason.includes('cancel or resume the yielded wait')) {
    return '有一次让出的等待还挂着，先在那条工作线上继续或取消它，再点一次。';
  }
  if (code === 'busy' && reason.includes('still holds its TaskLease')) {
    return '任务还占着执行租约，等它释放再点一次。';
  }
  if (code === 'invalid' && reason.includes('the disposition of a satisfied task is final')) {
    return '这个任务已经满足，处置不能再改。';
  }
  if (code === 'invalid' && reason.includes('no longer has a valid active required carrier')) {
    return '它是这项要求唯一的承担者。延后或取消前要先加一个新的承担者：告诉秘书，秘书会起草新的计划。';
  }
  if (code === 'invalid' && reason.includes('source gate task')) return '验收不能改。';
  if (code === 'invalid' && reason.includes('the Goal is cancelled')) return '目标已取消，计划不能再改。';
  if (code === 'revision_conflict' && reason.includes('is no longer a future task')) {
    return '这个任务已经跑过，只能改处置；要换做法，告诉秘书，秘书会起草带替代任务的计划。';
  }
  if (code === 'revision_conflict') return '计划刚变过，等页面刷新后再点一次。';
  return writeTextOf(error);
}

/** Y6 (d): attesting an unknown outcome. */
export function attestWriteTextOf(error: unknown): string {
  if (!(error instanceof RouteError)) return writeTextOf(error);
  const { code, reason } = error;
  if (code === 'busy' && reason.includes('does not hold the Host instance lease')) {
    return '这台 Host 没有执行租约，只有持有租约的 Host 能认定。';
  }
  if (code === 'busy' && reason.includes('has no unknown outcome to attest')) {
    return '这次执行的结果已经知道了，不用再认定。';
  }
  if (code === 'unavailable') return '暂时读不到执行记录，稍后重试。';
  if (code === 'revision_conflict') return '这次执行刚变过，等页面刷新后再看。';
  return writeTextOf(error);
}

/** Y6 (e): the card writes' own translations (answer and mark-as-seen). */
export function cardWriteTextOf(error: unknown): string {
  if (error instanceof RouteError && error.code === 'revision_conflict') {
    return '这张卡依据的事实刚变过，等页面刷新后再看一次。';
  }
  if (error instanceof RouteError && error.code === 'invalid'
    && error.reason.includes('names neither a stored option nor the explicit other selection')) {
    return '这张卡要选一项；只想说话，点‘问秘书’';
  }
  return writeTextOf(error);
}

const SETTINGS_WRITE_REASON_TEXT: Record<string, string> = {
  'commandsAllowed requires writeAllowed': '跑命令要先允许改文件',
  'the Host does not publish the workspace access switch': '这个工作区的权限由启动配置决定，这里改不了',
  'the settings file could not be written': '设置文件写不进去，可以重试',
};

/** 设置页的失败文字：已知原因换成中文句子；`checks/withdraw` 的 Host 原句本来就是
 *  中文，照用；其余（含原文）返回 null，由调用方写日志后给一句通用话。 */
export function settingsWriteTextOf(route: string, error: unknown): string | null {
  const code = error instanceof RouteError ? error.code : '';
  const reason = error instanceof RouteError ? error.reason : '';
  if (route === 'checks/withdraw' && /[\u4e00-\u9fff]/.test(reason)) return reason;
  /* E 第 3 件：固定工作区的两种 Host 原因用 `ACCESS_FIXED_TEXT` 的同一句，不再另抄。 */
  if (route === 'workspaces/access' && code === 'unsupported') {
    if (reason === "the start-up runtime configuration fixes this workspace's access") {
      return ACCESS_FIXED_TEXT.startup_binding;
    }
    if (reason === "a programmatic runtime fixes this workspace's access") {
      return ACCESS_FIXED_TEXT.programmatic_runtime;
    }
  }
  /* F：超过本机内存、进程数越界都交给 Host 判，按它的原因开头给中文句。 */
  if (route === 'resource-caps/save' && code === 'invalid') {
    if (reason.startsWith('memoryMaxMiB')) return '内存超出这台机器能设的范围';
    if (reason.startsWith('tasksMax')) return '进程数超出这台机器能设的范围';
  }
  if (route === 'knowledge-local' && code === 'unsupported'
    && reason === 'the checkout is not a git repository') {
    return '不在 git 仓库里，没有这一项。';
  }
  if (route === 'knowledge-local' && code === 'unavailable'
    && reason === 'the checkout of the workspace could not be read') {
    return '读不到这个工作区的检出，可以重试';
  }
  const known = SETTINGS_WRITE_REASON_TEXT[reason];
  if (known !== undefined) return known;
  if (route === 'command-review/save' && code === 'invalid') return '要 1 或更大的整数分钟；清空就回默认';
  return null;
}

/** 7D2 K: the two project writes' own failure text. A stale write already reread
 *  the page (`projectWrite`); everything else keeps `writeTextOf`. */
export function projectWriteTextOf(route: string, error: unknown): string {
  const code = error instanceof RouteError ? error.code : '';
  if (code === 'revision_conflict') {
    return route === 'projects/role-limits/set'
      ? '工作线上限刚被别处改过，已经重读，请再改一次。'
      : '这条规则刚被别处改过，已经重读，请再点一次。';
  }
  if (code === 'not_found' && route.startsWith('autonomy-rules/')) return '这条规则已经不在了。';
  return writeTextOf(error);
}

/** 命令页两个写口（`runCommand`、`stopCommand`）的失败文字：`unsupported` 是“这台 Host 跑不了命令”，
 * 只给命令页用、不进 `WRITE_ERROR_TEXT`（K7）；其余照 `writeTextOf`。 */
export function commandWriteTextOf(error: unknown): string {
  return error instanceof RouteError && error.code === 'unsupported'
    ? '这台 Host 现在跑不了命令（命令沙箱不可用，或 Host 正在关闭）。'
    : writeTextOf(error);
}

/** 5.5-3/5.5-11: the Goal control's own refusals. The three `busy` reasons are
 * the state machine's exact text (`goal-machine.ts:578`, `:592`, `:593`). */
export function goalControlTextOf(error: unknown): string {
  if (error instanceof RouteError) {
    if (error.code === 'busy') {
      if (error.reason === 'the Goal is already paused') return '目标已经暂停了。';
      if (error.reason === 'the Goal is not paused') return '目标没有暂停，不用继续。';
      if (error.reason === 'the Goal is already cancelled') return '目标已经取消了。';
    }
    if (error.code === 'revision_conflict') return '目标刚变过，页面已经重读，再点一次。';
  }
  return writeTextOf(error);
}

/* The Goal bar's own sentences, word for word from boot.ts's writes (`shownGoalWrite`, `acceptPartial`,
   `setGoalAutonomy`, `confirmCopy`), where they are written inline; the frozen old page keeps its own. */

/** No shown Goal, or its revision or GoalPhase pin was not read: a control cannot be pinned. */
export const NO_GOAL_STATE_TEXT = '暂时读不到目标状态，稍后再试。';

/** A Goal that waits for another pins that Goal too; its graph could not be read. */
export const PREVIOUS_GOAL_TEXT = '暂时读不到前一个目标的状态，稍后再试。';

export function acceptPartialTextOf(error: unknown): string {
  if (error instanceof RouteError && error.code === 'revision_conflict') return goalControlTextOf(error);
  if (error instanceof RouteError && error.code === 'busy') {
    switch (error.reason) {
      case 'the Goal is paused; a Goal that is not active is not completed': return '目标已暂停，先继续再结束。';
      case 'the Goal is cancelled; a Goal that is not active is not completed': return '目标已经取消，不能再结束。';
      case 'the Goal is already completed for its active Plan': return '这个目标的活动计划已经记了结果，不用再结束。';
    }
    if (error.reason.startsWith('an execution is not settled yet:')) return '还有执行没停下，等它停下再结束。';
  }
  return writeTextOf(error);
}

export function autonomyTextOf(error: unknown): string {
  if (error instanceof RouteError && error.code === 'revision_conflict') return '目标刚变过，已重新读取，请再选一次。';
  return writeTextOf(error);
}

export function copyConfirmTextOf(error: unknown): string {
  if (error instanceof RouteError && error.code === 'revision_conflict') return '原目标刚变过，已重新读取，请再确认一次。';
  return writeTextOf(error);
}

/** K3 L7: the unknown-call review's refusals; everything else keeps `writeTextOf`. */
export function reviewWriteTextOf(error: unknown): string {
  if (error instanceof RouteError) {
    if (error.code === 'busy' && error.reason === '已经在等你处理') return '这项任务已经暂停了，你在处理。';
    if (error.code === 'revision_conflict') return '这条核对记录刚变过，等页面刷新后再点一次。';
  }
  return writeTextOf(error);
}

/** K7: the delivery card's own translations; every other failure keeps `writeTextOf`. */
export function deliveryWriteTextOf(error: unknown): string {
  if (error instanceof RouteError && error.code === 'revision_conflict') {
    return '目标刚变过，等页面刷新后再点一次。';
  }
  if (error instanceof RouteError && error.code === 'invalid'
    && error.reason === 'the delivery was already accepted') {
    return '这次交付已经确认过。';
  }
  return writeTextOf(error);
}

/** 任务图的停止写口：撞版本有自己的一句，页面本来也会重读（N2）；其余照 `writeTextOf`。 */
export function stopWriteTextOf(error: unknown): string {
  return error instanceof RouteError && error.code === 'revision_conflict'
    ? '刚有变化，等页面刷新后再点一次。'
    : writeTextOf(error);
}

/** The exploration and knowledge writes' failure text. The stop/continue/deepen reasons are the
 * owner's own words; a commit's `unavailable` is git's (shown as it is), the two platform lease
 * reasons are shown as they are, and a bad workspace or a failed `git status` keeps the common
 * write text. `revision_conflict` and everything else falls back to `writeTextOf`. */
export function knowledgeWriteTextOf(error: unknown): string {
  if (error instanceof RouteError) {
    const exploration = error.route.startsWith('workspaces/exploration/');
    if (error.code === 'unsupported') {
      return exploration ? '这台 Host 没有开放探索控制。' : writeTextOf(error);
    }
    const reason = error.reason;
    if (exploration && error.code === 'invalid') {
      if (reason.includes('this workspace has no unfinished exploration')) return '这个工作区没有在进行的探索。';
      if (reason.includes('this exploration is not stopped')) return '探索没有停下，不用继续。';
      if (reason.includes('the exploration command was refused')) return '这次没能停下或继续，请重读后再试。';
      if (reason.includes('initialization is not complete')) return '初始化还没做完，不能再深一层。';
      if (reason.includes('the block is not in the catalogue')) return '这一块不在当前的架构图里。';
    }
    if (error.code === 'forbidden' && reason === '架构图和注记设置为只留在本机') {
      return '架构图和注记设置为只留在本机，不提交。';
    }
    if (error.code === 'unavailable' && error.route === 'knowledge/commit') {
      if (reason.startsWith('租约目录建不了：') || reason.startsWith('另一个 Host 正在写这个检出：')) return reason;
      if ((reason.startsWith('the workspace ') && reason.includes(' is not registered in the project'))
        || reason.startsWith('git status of ')) return writeTextOf(error);
      if (reason !== '') return '提交没成功：' + reason;
    }
    /* X9 (121-75, group2): a recovery shows only the backend's own Chinese sentence;
       every other reason keeps the common write text. */
    if (error.route === 'knowledge/recover') {
      if (error.code === 'revision_conflict') {
        if (reason === '检出的分支已经变了') return '检出的分支已经变了，没恢复。';
        if (reason === '文件在通知之后又被改过') return '这个文件在通知之后又被改过，没恢复。';
      }
      if (error.code === 'not_found') return '这一项已经恢复过了，或者不在了。';
      if (error.code === 'unavailable' && (
        reason.endsWith(' 的写日志读不出来')
        || reason.endsWith(' 按事件重建的内容不是平台当时写的')
        || reason.endsWith(' 的快照不在了')
        || reason.endsWith(' 在平台记录里已经没有了')
        || reason.includes(' 按事件重建不出来：')
        || reason.startsWith('租约目录建不了：')
        || reason.startsWith('另一个 Host 正在写这个检出：')
      )) return '没恢复：' + reason;
    }
  }
  return writeTextOf(error);
}

/** Ruling item 6: the page text is chosen by the reply code, never the raw
 * route or code. `boot` logs the raw facts; this table is the only translation. */
const READ_ERROR_TEXT: Record<string, string> = {
  not_found: '找不到这个目标。',
  unavailable: '暂时读不到，可以重试。',
  source_stale: '文件正在被改，下次刷新再读。',
};

export function pageTextOf(error: unknown): string {
  const code = error instanceof RouteError ? error.code : '';
  return READ_ERROR_TEXT[code] ?? '读取失败。';
}

/** A read or write failure the page does not show in full goes to the console (route, code, reason). */
export function logReadError(error: unknown): void {
  if (error instanceof RouteError) console.error(error.route, error.code, error.reason);
  else console.error(error);
}
