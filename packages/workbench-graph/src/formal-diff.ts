import type { ProjectFileGraphNodeV1, ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import {
  detectModuleCycles,
  normalizeDeclaredPath,
  type AdoptedArchitectureV1,
  type ModuleFileV1,
} from './codec.js';

export type PathOwnershipV1<T> =
  | { status: 'none' }
  | { status: 'owner'; owner: T; prefix: string }
  | { status: 'tie'; owners: T[]; prefix: string };

export type FormalObservedFindingKind =
  | 'ungrouped'
  | 'ambiguous'
  | 'unresolved'
  | 'import_undeclared'
  | 'cycle'
  | 'dependency_missing';

export interface FormalObservedFindingV1 {
  kind: FormalObservedFindingKind;
  moduleId: string | null;
  path: string | null;
  detail: string;
  certainty: 'proven' | 'unknown';
}

export interface FormalDiffSummary {
  total: number;
  byKind: Record<FormalObservedFindingKind, number>;
  markdown: string;
  truncated: boolean;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function prefixLength(filePath: string, rawPrefix: string): number | null {
  const prefix = normalizeDeclaredPath(rawPrefix);
  if (prefix === '.') return 0;
  if (filePath === prefix || filePath.startsWith(`${prefix}/`)) return prefix.length;
  return null;
}

/**
 * Longest legal path prefix wins; `.` matches at length 0; equal-longest tie yields `tie`.
 */
export function pathOwnershipOf<T>(
  filePath: string,
  candidates: readonly { value: T; paths: readonly string[] }[],
): PathOwnershipV1<T> {
  let bestLen = -1;
  let bestPrefix = '';
  const winners: T[] = [];

  for (const candidate of candidates) {
    let candidateBest = -1;
    let candidatePrefix = '';
    for (const p of candidate.paths) {
      const len = prefixLength(filePath, p);
      if (len !== null && len > candidateBest) {
        candidateBest = len;
        candidatePrefix = normalizeDeclaredPath(p);
      }
    }
    if (candidateBest < 0) continue;
    if (candidateBest > bestLen) {
      bestLen = candidateBest;
      bestPrefix = candidatePrefix;
      winners.length = 0;
      winners.push(candidate.value);
    } else if (candidateBest === bestLen) {
      winners.push(candidate.value);
    }
  }

  if (winners.length === 0) return { status: 'none' };
  if (winners.length === 1) return { status: 'owner', owner: winners[0]!, prefix: bestPrefix };
  return { status: 'tie', owners: winners, prefix: bestPrefix };
}

/**
 * Deterministic comparison of formal `.workbench/` module catalog vs static-analysis observed file graph.
 */
export function compareFormalObservedGraphs(
  architecture: AdoptedArchitectureV1,
  fileGraph: ProjectFileGraphV1,
): FormalObservedFindingV1[] {
  const modules = architecture.modules;
  const candidates = modules.map(mod => ({ value: mod, paths: mod.paths }));
  const ownershipCache = new Map<string, PathOwnershipV1<ModuleFileV1>>();
  const ownershipOf = (filePath: string): PathOwnershipV1<ModuleFileV1> => {
    let cached = ownershipCache.get(filePath);
    if (!cached) {
      cached = pathOwnershipOf(filePath, candidates);
      ownershipCache.set(filePath, cached);
    }
    return cached;
  };
  const ownerOf = (filePath: string): ModuleFileV1 | null => {
    const res = ownershipOf(filePath);
    return res.status === 'owner' ? res.owner : null;
  };

  const nodeByPath = new Map<string, ProjectFileGraphNodeV1>(fileGraph.nodes.map(n => [n.path, n]));
  const coverageByLang = new Map(fileGraph.languages.map(c => [c.language, c]));
  const unresolvedFrom = new Set(fileGraph.unresolved.map(u => u.from));
  const ambiguousModules = new Set<string>();
  const collected: FormalObservedFindingV1[] = [];

  for (const node of fileGraph.nodes) {
    const ownership = ownershipOf(node.path);
    if (ownership.status === 'owner') continue;
    if (ownership.status === 'none') {
      collected.push({
        kind: 'ungrouped',
        moduleId: null,
        path: node.path,
        detail: 'file is not covered by any module path',
        certainty: 'unknown',
      });
      continue;
    }
    if (node.language !== 'other') {
      for (const mod of ownership.owners) ambiguousModules.add(mod.id);
    }
    const ids = [...new Set(ownership.owners.map(o => o.id))].sort(compareAscii);
    collected.push({
      kind: 'ambiguous',
      moduleId: null,
      path: node.path,
      detail: `${ownership.prefix} matched multiple modules: ${ids.join(', ')}`,
      certainty: 'unknown',
    });
  }

  for (const entry of fileGraph.unresolved) {
    const owner = ownerOf(entry.from);
    collected.push({
      kind: 'unresolved',
      moduleId: owner ? owner.id : null,
      path: entry.from,
      detail: entry.reason ? `${entry.specifier} (${entry.reason})` : entry.specifier,
      certainty: 'unknown',
    });
  }

  const pairKey = (fromId: string, toId: string) => `${fromId}\u0001${toId}`;
  const declaredPairs = new Set(architecture.dependencies.map(d => pairKey(d.from, d.to)));
  const observedPairs = new Set<string>();
  const unknownReachModules = new Set<string>();

  for (const edge of fileGraph.edges) {
    const fromOwner = ownerOf(edge.from);
    if (fromOwner && ownershipOf(edge.to).status !== 'owner') {
      unknownReachModules.add(fromOwner.id);
    }
    const toOwner = ownerOf(edge.to);
    if (!fromOwner || !toOwner) continue;
    if (fromOwner.id === toOwner.id) continue;
    const key = pairKey(fromOwner.id, toOwner.id);
    observedPairs.add(key);
    if (!declaredPairs.has(key)) {
      collected.push({
        kind: 'import_undeclared',
        moduleId: fromOwner.id,
        path: edge.from,
        detail: `${fromOwner.id} -> ${toOwner.id} (${edge.from} -> ${edge.to})`,
        certainty: 'proven',
      });
    }
  }

  // 仅基于运行时非 typeOnly 边检测文件级循环依赖；import type 不构成运行时环。
  const runtimeEdges = fileGraph.edges.filter(e => !e.typeOnly);
  for (const component of detectModuleCycles(
    runtimeEdges.flatMap(e => [e.from, e.to]),
    runtimeEdges,
  )) {
    collected.push({
      kind: 'cycle',
      moduleId: null,
      path: component[0]!,
      detail: component.join(' <-> '),
      certainty: 'proven',
    });
  }

  const issuesTruncated = fileGraph.languages.some(
    cov => cov.language !== 'other' && cov.issueCount > cov.issues.length,
  );
  const skippedModules = new Set<string>();
  for (const cov of fileGraph.languages) {
    if (cov.language === 'other') continue;
    for (const issue of cov.issues) {
      if (issue.kind !== 'skipped' && issue.kind !== 'failed') continue;
      const ownership = ownershipOf(issue.path);
      if (ownership.status === 'owner') skippedModules.add(ownership.owner.id);
      else if (ownership.status === 'tie') {
        for (const owner of ownership.owners) skippedModules.add(owner.id);
      }
    }
  }

  const languageProven = (filePath: string): boolean => {
    const node = nodeByPath.get(filePath);
    if (!node) return false;
    const cov = coverageByLang.get(node.language);
    if (!cov || cov.edges !== 'supported' || cov.parsed < cov.files) return false;
    return !cov.issues.some(i => i.path === filePath && (i.kind === 'skipped' || i.kind === 'failed'));
  };

  const dependencyUnknown = (fromModule: ModuleFileV1): boolean => {
    if (unknownReachModules.has(fromModule.id) || skippedModules.has(fromModule.id)) return true;
    for (const node of fileGraph.nodes) {
      const owned = ownerOf(node.path);
      if (!owned || owned.id !== fromModule.id) continue;
      if (node.language === 'other') continue;
      if (unresolvedFrom.has(node.path) || !languageProven(node.path)) return true;
    }
    return false;
  };

  for (const dep of architecture.dependencies) {
    if (observedPairs.has(pairKey(dep.from, dep.to))) continue;
    const fromModule = modules.find(m => m.id === dep.from) ?? null;
    let certainty: FormalObservedFindingV1['certainty'] = 'proven';
    if (issuesTruncated || ambiguousModules.has(dep.from)) {
      certainty = 'unknown';
    } else if (fromModule && dependencyUnknown(fromModule)) {
      certainty = 'unknown';
    }
    collected.push({
      kind: 'dependency_missing',
      moduleId: dep.from,
      path: fromModule ? (fromModule.paths[0] ?? null) : null,
      detail: `${dep.from} -> ${dep.to}`,
      certainty,
    });
  }

  const seen = new Set<string>();
  const deduped: FormalObservedFindingV1[] = [];
  for (const item of collected) {
    const key = [item.kind, item.moduleId ?? '', item.path ?? '', item.detail].join('\u0001');
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  deduped.sort((a, b) => {
    if (a.path === null && b.path === null) return compareAscii(a.kind, b.kind);
    if (a.path === null) return 1;
    if (b.path === null) return -1;
    return compareAscii(a.path, b.path) || compareAscii(a.kind, b.kind) || compareAscii(a.detail, b.detail);
  });

  return deduped;
}

export function summarizeFormalDiff(
  findings: readonly FormalObservedFindingV1[],
  maxBytes = 16 * 1024,
): FormalDiffSummary {
  const byKind: Record<FormalObservedFindingKind, number> = {
    ungrouped: 0,
    ambiguous: 0,
    unresolved: 0,
    import_undeclared: 0,
    cycle: 0,
    dependency_missing: 0,
  };
  for (const f of findings) {
    byKind[f.kind] += 1;
  }

  const lines: string[] = [
    `## Formal vs Observed Architecture Diff`,
    `- Total findings: ${findings.length}`,
    `- Counts: import_undeclared=${byKind.import_undeclared}, dependency_missing=${byKind.dependency_missing}, cycle=${byKind.cycle}, unresolved=${byKind.unresolved}, ungrouped=${byKind.ungrouped}, ambiguous=${byKind.ambiguous}`,
  ];
  for (const f of findings) {
    const loc = f.path ? ` \`${f.path}\`` : '';
    const mod = f.moduleId ? ` [${f.moduleId}]` : '';
    lines.push(`- **${f.kind}** (${f.certainty})${mod}${loc}: ${f.detail}`);
  }
  const full = lines.join('\n');
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) {
    return { total: findings.length, byKind, markdown: full, truncated: false };
  }
  const notice = '\n\n...(truncated to byte limit)';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of full) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return { total: findings.length, byKind, markdown: out + notice, truncated: true };
}
