import { canonicalJson } from './canonical-json.js';
import type { ArchitectureSourceMapping } from './architecture-source.js';
import type { ModuleRef } from './core/identity.js';
import { declaredPathOf, pathOwnershipOf } from './path-ownership.js';

export type ModuleDefinition = {
  ref: ModuleRef;
  name: string;
  responsibility: string;
  paths: string[];
  interfaces: { id: string; description: string; paths: string[] }[];
};

export type ModuleContainment = {
  parentOf: { parent: ModuleRef; child: ModuleRef }[];
};

export type AdoptedArchitecture = {
  modules: ModuleDefinition[];
  dependencies: { from: ModuleRef; to: ModuleRef; reason: string }[];
  requireDag: boolean;
  containment?: ModuleContainment;
};

export type ArchitectureCatalogRef = {
  aggregateType: 'ArchitectureCatalog';
  projectId: string;
  baselineId: string;
  revision: number;
};

export type ArchitectureCatalogPinV1 = {
  catalogRef: ArchitectureCatalogRef;
  baseline: {
    ref: { aggregateType: 'ArchitectureBaselineRevision'; projectId: string; baselineId: string; revision: number };
    digest: string;
  };
};

export function moduleMappingsOf(catalog: AdoptedArchitecture): ArchitectureSourceMapping[] {
  return catalog.modules.map(module => ({
    id: module.ref.moduleId,
    kind: 'module' as const,
    paths: module.paths.map(declaredPathOf),
  }));
}

export function mappingsOf(catalog: AdoptedArchitecture): ArchitectureSourceMapping[] {
  return [
    ...moduleMappingsOf(catalog),
    ...catalog.modules.flatMap(module => module.interfaces
      .filter(entry => entry.paths.length > 0)
      .map(entry => ({
        id: canonicalJson([module.ref.moduleId, entry.id]),
        kind: 'interface' as const,
        paths: entry.paths.map(declaredPathOf),
      }))),
  ];
}

export type OwnershipV1 = { moduleId: string | null; interfaceId: string | null };

export function ownershipRuleOf(mappings: readonly ArchitectureSourceMapping[]): (path: string) => OwnershipV1 {
  const modules = mappings.filter(mapping => mapping.kind === 'module')
    .map(mapping => ({ value: mapping.id, paths: mapping.paths }));
  const interfacesByModule = new Map<string, { value: string; paths: readonly string[] }[]>();
  for (const mapping of mappings) {
    if (mapping.kind !== 'interface') continue;
    const identity = interfaceIdentityOf(mapping.id);
    if (identity === null) continue;
    const interfaces = interfacesByModule.get(identity.moduleId);
    const candidate = { value: identity.interfaceId, paths: mapping.paths };
    if (interfaces === undefined) interfacesByModule.set(identity.moduleId, [candidate]);
    else interfaces.push(candidate);
  }
  return path => {
    const module = pathOwnershipOf(path, modules);
    if (module.status !== 'owner') return { moduleId: null, interfaceId: null };
    const owned = pathOwnershipOf(path, interfacesByModule.get(module.owner) ?? []);
    return { moduleId: module.owner, interfaceId: owned.status === 'owner' ? owned.owner : null };
  };
}

export function ownerNodesOf(owner: OwnershipV1): string[] {
  if (owner.moduleId === null) return [];
  const module = 'module:' + owner.moduleId;
  return owner.interfaceId === null ? [module] : [module, 'interface:' + canonicalJson([owner.moduleId, owner.interfaceId])];
}

function interfaceIdentityOf(identity: string): { moduleId: string; interfaceId: string } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(identity); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') return null;
  return canonicalJson(parsed as string[]) === identity ? { moduleId: parsed[0], interfaceId: parsed[1] } : null;
}
