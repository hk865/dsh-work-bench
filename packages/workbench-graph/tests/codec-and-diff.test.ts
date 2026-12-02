import { describe, expect, it } from 'vitest';
import type { ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import {
  buildAdoptedArchitecture,
  compareFormalObservedGraphs,
  decodeArchitectureFile,
  decodeModuleFile,
  decodeNoteFile,
  encodeArchitectureFile,
  encodeModuleFile,
  encodeNoteFile,
  isSafeCatalogPath,
  parseAnchorString,
  pathOwnershipOf,
  summarizeFormalDiff,
} from '../src/index.js';

describe('.workbench/ codecs and formal-vs-observed diff', () => {
  it('round-trips architecture, module, and note files preserving verbatim body including ---', () => {
    const archBytes = encodeArchitectureFile({
      modules: ['web', 'core'],
      crossWorkspace: {
        dependsOn: [{ from: 'web', to: 'core', reason: 'UI calls core' }],
        contains: [],
      },
      baseline: {
        description: 'v1 baseline',
        constraints: [{ name: 'no-cycles', scope: 'all' }],
      },
    });
    const decodedArch = decodeArchitectureFile(archBytes);
    expect(typeof decodedArch).not.toBe('string');
    if (typeof decodedArch === 'string') return;
    expect(decodedArch.modules).toEqual(['core', 'web']);
    expect(decodedArch.baseline?.constraints).toEqual([{ name: 'no-cycles', scope: 'all' }]);

    const modBytes = encodeModuleFile({
      id: 'core',
      name: 'Core Engine',
      responsibility: 'Owns domain logic',
      paths: ['src/core'],
      interfaces: [{ id: 'api', description: 'Public exports', paths: ['src/core/index.ts'] }],
      dependsOn: [{ to: 'shared', reason: 'Uses utilities' }],
    });
    const decodedMod = decodeModuleFile('.workbench/modules/core.json', modBytes);
    expect(typeof decodedMod).not.toBe('string');
    if (typeof decodedMod === 'string') return;
    expect(decodedMod.id).toBe('core');
    expect(decodedMod.interfaces[0]?.id).toBe('api');

    const bodyWithSeparator = 'Line one\n---\nStill inside note body\nNo trailing trim ';
    const noteBytes = encodeNoteFile({
      anchor: { kind: 'module', moduleId: 'core' },
      extraAnchors: [{ kind: 'file', path: 'src/core/index.ts' }],
      kind: 'pitfall',
      topic: 'Prefix cache safety',
      conclusion: 'Keep static prompt prefix immutable across turns.',
      basisFiles: ['src/core/index.ts'],
      body: bodyWithSeparator,
    });
    const decodedNote = decodeNoteFile('.workbench/notes/core/n1.md', noteBytes);
    expect(typeof decodedNote).not.toBe('string');
    if (typeof decodedNote === 'string') return;
    expect(decodedNote.id).toBe('n1');
    expect(decodedNote.bucket).toBe('core');
    expect(decodedNote.body).toBe(bodyWithSeparator);
  });

  it('rejects traversal, local knowledge dir, and detects formal catalog conflicts', () => {
    expect(isSafeCatalogPath('src/core')).toBe(true);
    expect(isSafeCatalogPath('../secret')).toBe(false);
    expect(isSafeCatalogPath('.workbench/local/state.json')).toBe(false);
    expect(isSafeCatalogPath('/etc/passwd')).toBe(false);
    expect(parseAnchorString('interface:web/api')).toEqual({
      kind: 'interface',
      moduleId: 'web',
      interfaceId: 'api',
    });

    const badNote = decodeNoteFile('.workbench/notes/a/b.md', Buffer.from('wrong-header\n', 'utf8'));
    expect(typeof badNote).toBe('string');

    const built = buildAdoptedArchitecture(
      {
        modules: ['a', 'b', 'missing_mod'],
        crossWorkspace: { dependsOn: [], contains: [] },
      },
      [
        {
          path: '.workbench/modules/a1.json',
          module: {
            id: 'a',
            name: 'A1',
            responsibility: 'A',
            paths: ['src/shared'],
            interfaces: [],
            dependsOn: [{ to: 'b', reason: 'calls b' }],
          },
        },
        {
          path: '.workbench/modules/a2.json',
          module: {
            id: 'a',
            name: 'A2',
            responsibility: 'Dup A',
            paths: ['src/a'],
            interfaces: [],
            dependsOn: [],
          },
        },
        {
          path: '.workbench/modules/b.json',
          module: {
            id: 'b',
            name: 'B',
            responsibility: 'B',
            paths: ['src/shared'],
            interfaces: [],
            dependsOn: [
              { to: 'a', reason: 'cycle back to a' },
              { to: 'ghost', reason: 'dangling ref' },
            ],
          },
        },
      ],
    );

    const kinds = new Set(built.conflicts.map(c => c.kind));
    expect(kinds).toContain('duplicate_module_id');
    expect(kinds).toContain('module_without_file');
    expect(kinds).toContain('path_claimed_by_two_modules');
    expect(kinds).toContain('dangling_reference');
    expect(kinds).toContain('cycle');
  });

  it('produces all 6 finding kinds and proven/unknown certainties in compareFormalObservedGraphs', () => {
    const modA = {
      id: 'modA',
      name: 'Module A',
      responsibility: 'A',
      paths: ['src/a'],
      interfaces: [],
      dependsOn: [{ to: 'modC', reason: 'declared dep missing in observed code (proven)' }],
    };
    const modB = {
      id: 'modB',
      name: 'Module B',
      responsibility: 'B',
      paths: ['src/b', 'src/tie'],
      interfaces: [],
      dependsOn: [{ to: 'modC', reason: 'modB has unresolved import and ambiguous tie so certainty should be unknown' }],
    };
    const modC = {
      id: 'modC',
      name: 'Module C',
      responsibility: 'C',
      paths: ['src/c', 'src/tie'],
      interfaces: [],
      dependsOn: [],
    };

    const ownershipTie = pathOwnershipOf('src/tie/shared.ts', [
      { value: modB, paths: modB.paths },
      { value: modC, paths: modC.paths },
    ]);
    expect(ownershipTie.status).toBe('tie');

    const fileGraph: ProjectFileGraphV1 = {
      nodes: [
        { path: 'src/a/one.ts', digest: '1', byteSize: 10, language: 'typescript', nonBlankLines: 1, indexed: true },
        { path: 'src/b/two.ts', digest: '2', byteSize: 10, language: 'typescript', nonBlankLines: 1, indexed: true },
        { path: 'src/c/three.ts', digest: '3', byteSize: 10, language: 'typescript', nonBlankLines: 1, indexed: true },
        { path: 'src/tie/shared.ts', digest: '4', byteSize: 10, language: 'typescript', nonBlankLines: 1, indexed: true },
        { path: 'orphan.ts', digest: '5', byteSize: 10, language: 'typescript', nonBlankLines: 1, indexed: true },
      ],
      edges: [
        { from: 'src/a/one.ts', to: 'src/b/two.ts', count: 1 },
        { from: 'src/b/two.ts', to: 'src/a/one.ts', count: 1 },
      ],
      unresolved: [{ from: 'src/b/two.ts', specifier: './missing', reason: null }],
      languages: [
        {
          language: 'typescript',
          files: 5,
          parsed: 5,
          edges: 'supported',
          reason: null,
          notes: [],
          issues: [],
          issueCount: 0,
          complete: true,
        },
      ],
      complete: true,
      inventorySource: 'skip_list',
    };

    const findings = compareFormalObservedGraphs(
      {
        modules: [modA, modB, modC],
        dependencies: [
          { from: 'modA', to: 'modC', reason: 'declared dep' },
          { from: 'modB', to: 'modC', reason: 'declared dep' },
        ],
        containment: [],
        requireDag: true,
      },
      fileGraph,
    );

    expect(findings.some(f => f.kind === 'ungrouped' && f.path === 'orphan.ts')).toBe(true);
    expect(findings.some(f => f.kind === 'ambiguous' && f.path === 'src/tie/shared.ts')).toBe(true);
    expect(findings.some(f => f.kind === 'unresolved' && f.path === 'src/b/two.ts')).toBe(true);
    expect(findings.some(f => f.kind === 'import_undeclared' && f.moduleId === 'modA')).toBe(true);
    expect(findings.some(f => f.kind === 'cycle' && f.certainty === 'proven')).toBe(true);
    expect(
      findings.find(f => f.kind === 'dependency_missing' && f.moduleId === 'modA')?.certainty,
    ).toBe('proven');
    expect(
      findings.find(f => f.kind === 'dependency_missing' && f.moduleId === 'modB')?.certainty,
    ).toBe('unknown');

    const summary = summarizeFormalDiff(findings);
    expect(summary.total).toBe(findings.length);
    expect(Buffer.byteLength(summary.markdown, 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });
});
