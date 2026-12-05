/**
 * `@dsh-workbench/workbench-ui` Eval-to-Skill 候选派生与工作区 `.workbench/skills/<slug>.md` 安全落盘器。
 */
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import type { GateRunRecord, QualityGateService, UnknownCallReviewRecord } from '@dsh-workbench/quality-gate';
import type { EpicRecord, RolesEpicService } from '@dsh-workbench/roles-epic';
import { extractSkillCandidatesFromEvidence, redactSecretText, type EvalSkillCandidate } from '../trace-exporter.js';

export interface EpicSkillCandidateEntry {
  readonly epicId: string;
  readonly epicTitle: string;
  readonly candidate: EvalSkillCandidate;
}

const SLUG_SAFE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** 严格校验 Skill slug：仅允许小写字母/数字/连字符（`1..64`），直接拒绝包含 `/`、`\`、`..` 等路径穿越输入。 */
export function sanitizeSkillSlug(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || !SLUG_SAFE_RE.test(trimmed)) {
    throw new Error(`非法的 Skill slug: ${raw}`);
  }
  return trimmed;
}

/** 为服务端派生出的 `EvalSkillCandidate` 计算确定性 `.workbench/skills/<slug>.md` 文件名（仅由服务端决定）。 */
export function candidateSlugOf(epicId: string, candidate: EvalSkillCandidate): string {
  const kindPrefix =
    candidate.kind === 'rework_pattern'
      ? 'rework'
      : candidate.kind === 'unknown_side_effect'
        ? 'unknown-side-effect'
        : 'concurrency-overlap';
  const safeIdPart = epicId
    .slice(0, 8)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'epic';
  return sanitizeSkillSlug(`eval-${kindPrefix}-${safeIdPart}`);
}

/** 从工作区 Epics、Gate 验证链、K3 未知副作用与重叠门禁实时派生结构化 Skill 候选（零重型 git 子进程）。 */
export function deriveWorkspaceSkillCandidates(params: {
  epics: readonly EpicRecord[];
  gateRunsByEpic: ReadonlyMap<string, readonly GateRunRecord[]>;
  rolesEpic?: RolesEpicService;
  qualityGate?: QualityGateService;
  unknownReviews?: readonly UnknownCallReviewRecord[];
  workspaceRoot: string;
}): EpicSkillCandidateEntry[] {
  const out: EpicSkillCandidateEntry[] = [];
  for (const epic of params.epics) {
    const gates = params.gateRunsByEpic.get(epic.id) ?? [];
    const multiAttemptNodes = new Set<string>();
    const activeNodes: string[] = [];
    for (const n of epic.nodes) {
      const attempts = n.attempts ?? [];
      if (attempts.length > 0) activeNodes.push(n.id);
      if (attempts.length > 1) {
        multiAttemptNodes.add(n.id);
      }
      if (attempts.some(a => a.status === 'failed')) {
        multiAttemptNodes.add(n.id);
      }
    }
    const autoReworkCapHitCount = gates.filter(
      g => g.verdict === 'escalated' && g.evidence?.['stopReason'] === 'auto_rework_cap_reached',
    ).length;
    if (gates.some(g => g.verdict !== 'pass') && multiAttemptNodes.size === 0 && epic.nodes[0]) {
      multiAttemptNodes.add(epic.nodes[0].id);
    }

    const epicReviews = (params.unknownReviews ?? []).filter(r => r.epicId === epic.id);
    const overlapGates = params.rolesEpic?.listOverlapGates?.(epic.id, params.workspaceRoot) ?? [];

    const candidates = extractSkillCandidatesFromEvidence({
      epicId: epic.id,
      multiAttemptNodeIds: [...multiAttemptNodes],
      autoReworkCapHitCount,
      unknownCallCount: epicReviews.length,
      activeOrAttemptedNodeIds: activeNodes,
      overlapGateNodeIds: overlapGates.map(g => g.candidateNodeId),
      overlapGateCount: overlapGates.length,
      redact: true,
    });
    for (const candidate of candidates) {
      out.push({ epicId: epic.id, epicTitle: epic.title, candidate });
    }
  }
  return out;
}

/** 生成符合 `loadWorkspaceSkillOverrides`（rank 180 渐进披露）的脱敏 Skill Markdown 正文。 */
export function renderSkillOverrideMarkdown(
  candidate: EvalSkillCandidate,
  slug: string,
  opts: { epicId: string; epicTitle: string; humanNote?: string } = { epicId: '', epicTitle: '' },
): string {
  const safeSlug = sanitizeSkillSlug(slug);
  const safeDesc = redactSecretText(`${candidate.title}：${candidate.reason}`).replace(/[\r\n]+/g, ' ').slice(0, 160);
  const safeTitle = redactSecretText(candidate.title);
  const safeReason = redactSecretText(candidate.reason);
  const safeRule = redactSecretText(candidate.suggestedRule);
  const safeEpicTitle = redactSecretText(opts.epicTitle || opts.epicId);
  const safeHumanNote = opts.humanNote?.trim() ? redactSecretText(opts.humanNote.trim()) : '';

  const lines = [
    '---',
    `name: ${safeSlug}`,
    `description: "${safeDesc.replace(/"/g, '\\"')}"`,
    '---',
    '',
    `# ${safeTitle}`,
    '',
    `- 来源：Eval-to-Skill 审批（Epic: ${safeEpicTitle || candidate.id} · 目标角色: ${candidate.roleKind}）`,
    `- 触发原因：${safeReason}`,
    `- 证据节点：${candidate.evidenceNodeIds.length > 0 ? candidate.evidenceNodeIds.join(', ') : '无'}`,
    '',
    '## 执行规程',
    '',
    safeRule,
  ];
  if (safeHumanNote) {
    lines.push('', '## 人工审批备注', '', safeHumanNote);
  }
  lines.push('');
  return lines.join('\n');
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<void> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝访问符号链接路径：${targetPath}`);
    }
  } catch (err) {
    if ((err as { code?: string })?.code === 'ENOENT') return;
    throw err;
  }
}

/**
 * 在 `<workspaceRoot>/.workbench/skills/<slug>.md` 安全落盘 Skill 覆盖文件：
 * 逐级打开并持有已校验 `O_DIRECTORY | O_NOFOLLOW` 目录句柄（Linux 经 `/proc/self/fd/<fd>` 绑定同一内核目录 inode），
 * 创建同目录临时文件后原子 `rename`，彻底阻断父目录并发替换或目标符号链接造成的 TOCTOU 越界覆盖。
 */
export async function writeWorkspaceSkillOverrideSafe(
  workspaceRoot: string,
  slug: string,
  content: string,
): Promise<{ filePath: string; relPath: string }> {
  const safeSlug = sanitizeSkillSlug(slug);
  const realRoot = await realpath(path.resolve(workspaceRoot));
  const dirFlags =
    fsConstants.O_RDONLY
    | (typeof fsConstants.O_DIRECTORY === 'number' ? fsConstants.O_DIRECTORY : 0)
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fileFlags =
    fsConstants.O_WRONLY
    | fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  const openPinnedSubdir = async (parentDirPath: string, name: string) => {
    const childPath = path.join(parentDirPath, name);
    await assertNotSymlinkIfExists(childPath);
    try {
      await mkdir(childPath, { mode: 0o700 });
    } catch (err) {
      if ((err as { code?: string })?.code !== 'EEXIST') throw err;
    }
    const fh = await open(childPath, dirFlags);
    try {
      const fdPath = process.platform === 'linux' ? `/proc/self/fd/${fh.fd}` : childPath;
      const realChild = await realpath(fdPath);
      if (!realChild.startsWith(realRoot + path.sep)) {
        throw new Error(`目录越出工作区边界：${realChild}`);
      }
      return { fh, basePath: fdPath, realChild };
    } catch (err) {
      await fh.close().catch(() => undefined);
      throw err;
    }
  };

  const rootFh = await open(realRoot, dirFlags);
  let wbPinned: { fh: Awaited<ReturnType<typeof open>>; basePath: string; realChild: string } | undefined;
  let skillsPinned: { fh: Awaited<ReturnType<typeof open>>; basePath: string; realChild: string } | undefined;
  try {
    const rootBase = process.platform === 'linux' ? `/proc/self/fd/${rootFh.fd}` : realRoot;
    wbPinned = await openPinnedSubdir(rootBase, '.workbench');
    skillsPinned = await openPinnedSubdir(wbPinned.basePath, 'skills');

    const pinnedDir = skillsPinned.basePath;
    const targetName = `${safeSlug}.md`;
    const targetViaFd = path.join(pinnedDir, targetName);
    await assertNotSymlinkIfExists(targetViaFd);

    const tmpName = `.tmp-${safeSlug}-${randomUUID()}.md`;
    const tmpViaFd = path.join(pinnedDir, tmpName);
    const fh = await open(tmpViaFd, fileFlags, 0o600);
    try {
      await fh.writeFile(content, 'utf8');
      await fh.close();
    } catch (err) {
      await fh.close().catch(() => undefined);
      await unlink(tmpViaFd).catch(() => undefined);
      throw err;
    }

    try {
      await assertNotSymlinkIfExists(targetViaFd);
      await rename(tmpViaFd, targetViaFd);
    } catch (err) {
      await unlink(tmpViaFd).catch(() => undefined);
      throw err;
    }

    return {
      filePath: path.join(skillsPinned.realChild, targetName),
      relPath: `.workbench/skills/${targetName}`,
    };
  } finally {
    await skillsPinned?.fh.close().catch(() => undefined);
    await wbPinned?.fh.close().catch(() => undefined);
    await rootFh.close().catch(() => undefined);
  }
}
