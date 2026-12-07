/**
 * `@dsh-workbench/workbench-graph` 周期反思总结笔记生成：
 * 在 Epic 完成或里程碑节点结算后，将零散返工失败、Worktree 碰撞与契约变更
 * 确定性整理为 `kind: 'reflection'` 结构化 Markdown 笔记，复用现有 6 张 SQLite 表索引（零新表）。
 */
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NoteTrustState } from './codec.js';
import { TRUSTED_VERIFIER_ROLES } from './note-helpers.js';
import type { GraphServiceHost, RecordNoteResult } from './service-types.js';

export interface EpicReflectionInput {
  readonly epicId: string;
  readonly epicTitle: string;
  readonly anchor?: string;
  readonly basisPaths?: readonly string[];
  readonly failureSummaries?: readonly string[];
  readonly overlapConflicts?: readonly string[];
  readonly contractAdjustments?: readonly string[];
  readonly skillCandidateTitles?: readonly string[];
  readonly completedNodeCount?: number;
  readonly totalNodeCount?: number;
  readonly trustState?: NoteTrustState;
  readonly actorRole?: string;
  readonly updatedBy?: string;
}

function sanitizeReflectionSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return (cleaned || 'epic').slice(0, 48);
}

function findFirstWorkspaceFile(workspaceRoot: string): string | null {
  const absRoot = resolve(workspaceRoot);
  if (existsSync(join(absRoot, 'package.json'))) return 'package.json';
  const queue = [''];
  while (queue.length > 0) {
    const relDir = queue.shift()!;
    const absDir = relDir ? join(absRoot, relDir) : absRoot;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === '.workbench' || ent.name === 'node_modules' || ent.isSymbolicLink()) {
        continue;
      }
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isFile()) return rel;
      if (ent.isDirectory() && !rel.includes('/')) queue.push(rel);
    }
  }
  return null;
}

/**
 * 为已完成的 Epic 生成或刷新一条 `kind: 'reflection'` 周期反思笔记。
 * 通过既有 `recordNote` 走 PathBoundary 与 SQLite FTS5 全链路索引，不新增 SQLite 表。
 */
export async function runRecordEpicReflection(
  host: Pick<GraphServiceHost, 'loadArchitecture' | 'defaultLineRef'>,
  recordNote: (workspaceRoot: string, input: {
    noteId: string;
    kind: 'reflection';
    anchor: string;
    topic: string;
    conclusion: string;
    basisPaths?: string[];
    trustState?: NoteTrustState;
    updatedBy?: string;
    actorRole?: string;
    bucket?: string;
    body: string;
  }) => Promise<RecordNoteResult>,
  workspaceRoot: string,
  input: EpicReflectionInput,
): Promise<RecordNoteResult> {
  const cleanBasis = [...new Set((input.basisPaths ?? []).map(p => p.trim()).filter(Boolean))];

  let anchor = input.anchor?.trim() ?? '';
  if (!anchor) {
    if (cleanBasis.length > 0) {
      anchor = `file:${cleanBasis[0]}`;
    } else {
      const catalog = await host.loadArchitecture(workspaceRoot).catch(() => null);
      const firstMod = catalog && catalog.status !== 'missing' ? catalog.adopted?.modules[0]?.id : undefined;
      if (firstMod) {
        anchor = `module:${firstMod}`;
      } else {
        const firstFile = findFirstWorkspaceFile(workspaceRoot);
        anchor = firstFile ? `file:${firstFile}` : 'module:workspace';
      }
    }
  }

  const failures = (input.failureSummaries ?? []).map(s => s.trim()).filter(Boolean);
  const overlaps = (input.overlapConflicts ?? []).map(s => s.trim()).filter(Boolean);
  const contracts = (input.contractAdjustments ?? []).map(s => s.trim()).filter(Boolean);
  const skillTitles = (input.skillCandidateTitles ?? []).map(s => s.trim()).filter(Boolean);

  const summaryParts: string[] = [];
  if (typeof input.completedNodeCount === 'number' && typeof input.totalNodeCount === 'number') {
    summaryParts.push(`完成 ${input.completedNodeCount}/${input.totalNodeCount} 节点`);
  }
  if (failures.length > 0) summaryParts.push(`验证失败/返工 ${failures.length} 项`);
  if (overlaps.length > 0) summaryParts.push(`并发碰撞 ${overlaps.length} 项`);
  if (contracts.length > 0) summaryParts.push(`契约变更 ${contracts.length} 项`);
  if (skillTitles.length > 0) summaryParts.push(`Skill 候选 ${skillTitles.length} 条`);

  const conclusion =
    summaryParts.length > 0
      ? `Epic「${input.epicTitle}」周期复盘：${summaryParts.join('，')}。`
      : `Epic「${input.epicTitle}」已完成并形成周期反思记录。`;

  const sections: string[] = [`## Epic 周期反思：${input.epicTitle}（${input.epicId}）`];
  if (failures.length > 0) {
    sections.push('### 失败与返工摘要\n' + failures.map(f => `- ${f}`).join('\n'));
  }
  if (overlaps.length > 0) {
    sections.push('### 并发碰撞与边界冲突\n' + overlaps.map(o => `- ${o}`).join('\n'));
  }
  if (contracts.length > 0) {
    sections.push('### 契约修订摘要\n' + contracts.map(c => `- ${c}`).join('\n'));
  }
  if (skillTitles.length > 0) {
    sections.push('### 候选可沉淀规程\n' + skillTitles.map(t => `- ${t}`).join('\n'));
  }
  if (failures.length === 0 && overlaps.length === 0 && contracts.length === 0 && skillTitles.length === 0) {
    sections.push('本次 Epic 顺畅收口，无额外返工或边界冲突。');
  }

  // 仅依据显式传入的 actorRole 鉴权；缺省或非可信角色一律降级为 observed，绝不从 updatedBy 反推权限。
  const actorRole = input.actorRole?.trim() || 'unknown';
  const isTrusted = TRUSTED_VERIFIER_ROLES.has(actorRole);
  const updatedBy = actorRole !== 'unknown' ? actorRole : (input.updatedBy?.trim() || undefined);
  return recordNote(workspaceRoot, {
    noteId: `reflection-${sanitizeReflectionSlug(input.epicId)}`,
    kind: 'reflection',
    anchor,
    bucket: 'reflections',
    topic: `Epic 周期反思：${input.epicTitle}`,
    conclusion,
    basisPaths: cleanBasis,
    trustState: isTrusted ? (input.trustState ?? 'verified') : 'observed',
    ...(updatedBy !== undefined ? { updatedBy } : {}),
    actorRole,
    body: sections.join('\n\n'),
  });
}
