import { posix } from 'node:path';

export const KNOWLEDGE_DIRECTORY = '.workbench';
export const ARCHITECTURE_FILE_PATH = `${KNOWLEDGE_DIRECTORY}/architecture.json`;
export const MODULES_DIRECTORY = `${KNOWLEDGE_DIRECTORY}/modules`;
export const NOTES_DIRECTORY = `${KNOWLEDGE_DIRECTORY}/notes`;
export const LOCAL_KNOWLEDGE_DIRECTORY = `${KNOWLEDGE_DIRECTORY}/local`;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ModuleInterfaceV1 {
  id: string;
  description: string;
  paths: string[];
}

export interface ModuleDependencyV1 {
  to: string;
  reason: string;
}

export interface ModuleFileV1 {
  id: string;
  name: string;
  responsibility: string;
  paths: string[];
  interfaces: ModuleInterfaceV1[];
  contains?: string[];
  dependsOn: ModuleDependencyV1[];
}

export interface ArchitectureFileV1 {
  modules: string[];
  crossWorkspace: {
    dependsOn: { from: string; to: string; reason: string }[];
    contains: { parent: string; child: string }[];
  };
  baseline?: {
    description: string;
    constraints: { name: string; scope: string }[];
  };
}

export interface AdoptedArchitectureV1 {
  modules: ModuleFileV1[];
  dependencies: { from: string; to: string; reason: string }[];
  containment: { parent: string; child: string }[];
  requireDag: boolean;
}

export type KnowledgeConflictKind =
  | 'duplicate_module_id'
  | 'dangling_reference'
  | 'module_without_file'
  | 'path_claimed_by_two_modules'
  | 'cycle';

export interface KnowledgeConflictV1 {
  kind: KnowledgeConflictKind;
  moduleIds: string[];
  paths: string[];
  reason: string;
}

export const NOTE_KINDS = [
  'convention',
  'pitfall',
  'tradeoff',
  'open_question',
  'preference',
  'decision',
  'understanding',
  'link',
  'flow',
  'reflection',
] as const;

export type NoteKindV1 = (typeof NOTE_KINDS)[number];

/** 语义笔记轻量可信状态：`observed` 表示一线即时记录尚未复核，`verified` 表示已核实对齐。 */
export type NoteTrustState = 'observed' | 'verified';

/** 节点级知识锚点（模块 / 模块接口 / 工作区相对文件）。 */
export type NodeAnchorV1 =
  | { kind: 'module'; moduleId: string }
  | { kind: 'interface'; moduleId: string; interfaceId: string }
  | { kind: 'file'; path: string };

/** 边级知识锚点：严格区分正式架构依赖边、静态导入边与动态桥接边，禁止嵌套 edge 锚点。 */
export type EdgeAnchorV1 =
  | { kind: 'edge'; source: 'formal'; from: NodeAnchorV1; to: NodeAnchorV1; key: string }
  | { kind: 'edge'; source: 'import'; from: { kind: 'file'; path: string }; to: { kind: 'file'; path: string } }
  | { kind: 'edge'; source: 'dynamic'; from: NodeAnchorV1; to: NodeAnchorV1; key: string };

/** 笔记锚点联合类型（节点锚点或边锚点）。 */
export type NoteAnchorV1 = NodeAnchorV1 | EdgeAnchorV1;

/** 依据变更判定策略：`content` 为任意字节变动即标脏（默认）；`export-contract` 仅在导出签名变动时标脏。 */
export type NoteBasisPolicy = 'content' | 'export-contract';

/** `flow` 笔记的结构化执行步骤，按有序边串联并可附带步骤说明。 */
export interface NoteFlowStepV1 {
  via: EdgeAnchorV1;
  label?: string;
}

export interface NoteHeaderV1 {
  anchor: NoteAnchorV1;
  extraAnchors: NoteAnchorV1[];
  kind: NoteKindV1;
  topic: string;
  conclusion: string;
  basisFiles: string[];
  /** 可选轻量可信状态，向后兼容旧版不含该字段的笔记。 */
  trustState?: NoteTrustState;
  /** 最近一次编写或核验该笔记的角色/Agent 标识。 */
  updatedBy?: string;
  /** 最近一次写入或核验的 ISO 时间戳。 */
  updatedAt?: string;
  /** 当新 ADR 决策替代旧决策时指向被替代的 noteId。 */
  supersedes?: string;
  /** 可信核验者角色（如 `scribe` / `human`），仅由核验或可信维护链路写入。 */
  verifiedBy?: string;
  /** 可选模块文档章节排序权重（非负安全整数）。 */
  docOrder?: number;
  /** 可选依据漂移策略（省略等同 `'content'`）。 */
  basisPolicy?: NoteBasisPolicy;
  /** 可选结构化流程步骤（仅 `kind === 'flow'` 允许）。 */
  steps?: ReadonlyArray<NoteFlowStepV1>;
  /** 核验或写入时随 Git 提交的 basisFiles 指纹基准，保障跨 worktree/重建索引时不丢失漂移检测。 */
  basisHashes?: Readonly<Record<string, string>>;
  /** 核验或写入时捕获的依据文件公开导出声明指纹基准（`path -> { symbolName: sig1:... }`），用于免疫纯注释/实现体内部改动误报。 */
  basisSymbolDigests?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface NoteFileV1 extends NoteHeaderV1 {
  id: string;
  bucket: string;
  body: string;
}

const NOTE_FORMAT_LINE = '--- knowledge-note@1';
const NOTE_FILE_PATTERN = new RegExp(`^${KNOWLEDGE_DIRECTORY.replace('.', '\\.')}/notes/([^/]+)/([^/]+)\\.md$`);
const MODULE_FILE_PATTERN = new RegExp(`^${KNOWLEDGE_DIRECTORY.replace('.', '\\.')}/modules/([^/]+)\\.json$`);
const VALID_NOTE_KINDS = new Set<string>(NOTE_KINDS);

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(obj).every(key => allowedSet.has(key));
}

function keysAre(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  return hasOnlyKeys(obj, [...required, ...optional]) && required.every(key => Object.hasOwn(obj, key));
}

export function withinKnowledgeDirectory(relPath: string): boolean {
  return relPath === KNOWLEDGE_DIRECTORY || relPath.startsWith(`${KNOWLEDGE_DIRECTORY}/`);
}

export function withinLocalKnowledgeDirectory(relPath: string): boolean {
  return relPath === LOCAL_KNOWLEDGE_DIRECTORY || relPath.startsWith(`${LOCAL_KNOWLEDGE_DIRECTORY}/`);
}

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA_HEX_PATTERN = /^[a-f0-9]{40,64}$/;

/** 统一校验安全的 noteId 片段（写入入口与解码器共用，拒绝孤立 UTF-16 代理码元）。 */
export function isSafeNoteIdSegment(segment: string): boolean {
  return (
    typeof segment === 'string'
    && segment.length > 0
    && segment.isWellFormed()
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('/')
    && !segment.includes('\\')
    && !segment.includes('\0')
    && !segment.startsWith('.')
  );
}

/** 校验严格 ISO-8601 时间戳格式。 */
export function isValidIsoTimestamp(value: string): boolean {
  return ISO_TIMESTAMP_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

/**
 * Validate a relative path for `.workbench/` catalog entries (module paths, basisFiles, notes).
 */
export function isSafeCatalogPath(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || !raw.isWellFormed()) return false;
  if (raw.includes('\0') || raw.includes('\\') || raw.includes(':')) return false;
  if (raw.startsWith('/')) return false;
  if (raw === '.') return true;
  const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (trimmed.length === 0) return false;
  const normalized = posix.normalize(trimmed);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return false;
  const segments = normalized.split('/');
  if (segments.some(seg => seg.length === 0 || seg === '.' || seg === '..')) return false;
  if (withinLocalKnowledgeDirectory(normalized) || segments[0] === '.git') return false;
  return true;
}

export function normalizeDeclaredPath(raw: string): string {
  if (raw === '.') return '.';
  return raw.replace(/\/+$/, '');
}

export function moduleIdFromFilePath(relPath: string): string | null {
  return MODULE_FILE_PATTERN.exec(relPath)?.[1] ?? null;
}

export function noteRefFromFilePath(relPath: string): { bucket: string; noteId: string } | null {
  const match = NOTE_FILE_PATTERN.exec(relPath);
  if (!match || !match[1] || !match[2]) return null;
  return { bucket: match[1], noteId: match[2] };
}

function setOwnDictProp<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function canonicalSortValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(item => canonicalSortValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort(compareAscii)) {
      const child = value[key];
      if (child !== undefined) {
        setOwnDictProp(out, key, canonicalSortValue(child));
      }
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: JsonValue): string {
  return JSON.stringify(canonicalSortValue(value));
}

export function canonicalPrettyJson(value: JsonValue): string {
  return `${JSON.stringify(canonicalSortValue(value), null, 2)}\n`;
}

export function encodeArchitectureFile(arch: ArchitectureFileV1): Uint8Array {
  const normalized: ArchitectureFileV1 = {
    modules: [...new Set(arch.modules)].sort(compareAscii),
    crossWorkspace: {
      dependsOn: [...arch.crossWorkspace.dependsOn].sort(
        (a, b) => compareAscii(a.from, b.from) || compareAscii(a.to, b.to),
      ),
      contains: [...arch.crossWorkspace.contains].sort(
        (a, b) => compareAscii(a.parent, b.parent) || compareAscii(a.child, b.child),
      ),
    },
    ...(arch.baseline ? { baseline: arch.baseline } : {}),
  };
  return new TextEncoder().encode(canonicalPrettyJson(normalized as unknown as JsonValue));
}

export function decodeArchitectureFile(bytes: Uint8Array): ArchitectureFileV1 | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return `${ARCHITECTURE_FILE_PATH}: invalid UTF-8 JSON object`;
  }
  if (!isRecord(parsed) || !keysAre(parsed, ['modules', 'crossWorkspace'], ['baseline'])) {
    return `${ARCHITECTURE_FILE_PATH}: must carry modules, crossWorkspace, and optional baseline`;
  }
  if (!Array.isArray(parsed['modules']) || !parsed['modules'].every(isNonEmptyString)) {
    return `${ARCHITECTURE_FILE_PATH}: modules must be an array of non-empty strings`;
  }
  const cross = parsed['crossWorkspace'];
  if (
    !isRecord(cross)
    || !keysAre(cross, ['dependsOn', 'contains'])
    || !Array.isArray(cross['dependsOn'])
    || !Array.isArray(cross['contains'])
  ) {
    return `${ARCHITECTURE_FILE_PATH}: invalid crossWorkspace shape`;
  }
  const dependsOn: { from: string; to: string; reason: string }[] = [];
  for (const dep of cross['dependsOn']) {
    if (
      !isRecord(dep)
      || !keysAre(dep, ['from', 'to', 'reason'])
      || !isNonEmptyString(dep['from'])
      || !isNonEmptyString(dep['to'])
      || !isNonEmptyString(dep['reason'])
    ) {
      return `${ARCHITECTURE_FILE_PATH}: invalid crossWorkspace.dependsOn item`;
    }
    dependsOn.push({ from: dep['from'], to: dep['to'], reason: dep['reason'] });
  }
  const contains: { parent: string; child: string }[] = [];
  for (const pair of cross['contains']) {
    if (
      !isRecord(pair)
      || !keysAre(pair, ['parent', 'child'])
      || !isNonEmptyString(pair['parent'])
      || !isNonEmptyString(pair['child'])
    ) {
      return `${ARCHITECTURE_FILE_PATH}: invalid crossWorkspace.contains item`;
    }
    contains.push({ parent: pair['parent'], child: pair['child'] });
  }

  let baseline: ArchitectureFileV1['baseline'];
  if (parsed['baseline'] !== undefined) {
    const b = parsed['baseline'];
    if (
      !isRecord(b)
      || !keysAre(b, ['description', 'constraints'])
      || typeof b['description'] !== 'string'
      || !Array.isArray(b['constraints'])
    ) {
      return `${ARCHITECTURE_FILE_PATH}: invalid baseline`;
    }
    const constraints: { name: string; scope: string }[] = [];
    for (const c of b['constraints']) {
      if (!isRecord(c) || !keysAre(c, ['name', 'scope']) || !isNonEmptyString(c['name']) || !isNonEmptyString(c['scope'])) {
        return `${ARCHITECTURE_FILE_PATH}: invalid baseline constraint`;
      }
      constraints.push({ name: c['name'], scope: c['scope'] });
    }
    baseline = { description: b['description'], constraints };
  }

  return {
    modules: [...parsed['modules']],
    crossWorkspace: { dependsOn, contains },
    ...(baseline ? { baseline } : {}),
  };
}

export function encodeModuleFile(mod: ModuleFileV1): Uint8Array {
  const normalized: ModuleFileV1 = {
    id: mod.id,
    name: mod.name,
    responsibility: mod.responsibility,
    paths: [...mod.paths],
    interfaces: mod.interfaces.map(iface => ({
      id: iface.id,
      description: iface.description,
      paths: [...iface.paths],
    })),
    ...(mod.contains !== undefined ? { contains: [...mod.contains] } : {}),
    dependsOn: [...mod.dependsOn].sort((a, b) => compareAscii(a.to, b.to)),
  };
  return new TextEncoder().encode(canonicalPrettyJson(normalized as unknown as JsonValue));
}

export function decodeModuleFile(relPath: string, bytes: Uint8Array): ModuleFileV1 | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return `${relPath}: invalid UTF-8 JSON object`;
  }
  if (!isRecord(parsed) || !keysAre(parsed, ['id', 'name', 'responsibility', 'paths', 'interfaces', 'dependsOn'], ['contains'])) {
    return `${relPath}: invalid module schema keys`;
  }
  const id = parsed['id'];
  const name = parsed['name'];
  const responsibility = parsed['responsibility'];
  if (!isNonEmptyString(id) || !isNonEmptyString(name) || !isNonEmptyString(responsibility)) {
    return `${relPath}: id, name, and responsibility must be non-empty strings`;
  }
  if (!Array.isArray(parsed['paths']) || !parsed['paths'].every(p => typeof p === 'string' && isSafeCatalogPath(p))) {
    return `${relPath}: paths must be valid project-relative paths`;
  }
  if (!Array.isArray(parsed['interfaces'])) {
    return `${relPath}: interfaces must be an array`;
  }
  const interfaces: ModuleInterfaceV1[] = [];
  for (const item of parsed['interfaces']) {
    if (
      !isRecord(item)
      || !keysAre(item, ['id', 'description', 'paths'])
      || !isNonEmptyString(item['id'])
      || !isNonEmptyString(item['description'])
      || !Array.isArray(item['paths'])
      || !item['paths'].every(p => typeof p === 'string' && isSafeCatalogPath(p))
    ) {
      return `${relPath}: invalid interface definition`;
    }
    interfaces.push({
      id: item['id'],
      description: item['description'],
      paths: [...item['paths']],
    });
  }
  let contains: string[] | undefined;
  if (parsed['contains'] !== undefined) {
    if (!Array.isArray(parsed['contains']) || !parsed['contains'].every(isNonEmptyString)) {
      return `${relPath}: contains must be non-empty module IDs`;
    }
    contains = [...parsed['contains']];
  }
  if (!Array.isArray(parsed['dependsOn'])) {
    return `${relPath}: dependsOn must be an array`;
  }
  const dependsOn: ModuleDependencyV1[] = [];
  for (const dep of parsed['dependsOn']) {
    if (!isRecord(dep) || !keysAre(dep, ['to', 'reason']) || !isNonEmptyString(dep['to']) || !isNonEmptyString(dep['reason'])) {
      return `${relPath}: invalid dependsOn entry`;
    }
    dependsOn.push({ to: dep['to'], reason: dep['reason'] });
  }
  return {
    id,
    name,
    responsibility,
    paths: [...parsed['paths']],
    interfaces,
    ...(contains !== undefined ? { contains } : {}),
    dependsOn,
  };
}

/** 校验边锚点的 `key` 为非空、无控制字符/首尾空白且格式良构的稳定标识符（允许单行可打印内部空格，编码时经 encodeURIComponent 保护）。 */
export function isSafeEdgeKey(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value === value.trim()
    && value.isWellFormed()
    && !/[\x00-\x1f\x7f]/.test(value)
  );
}

function parseNodeAnchorString(raw: string): NodeAnchorV1 | null {
  const trimmed = raw.trim();
  if (!trimmed.isWellFormed()) return null;
  if (trimmed.startsWith('module:')) {
    const moduleId = trimmed.slice('module:'.length).trim();
    return moduleId.length > 0 && moduleId.isWellFormed() ? { kind: 'module', moduleId } : null;
  }
  if (trimmed.startsWith('interface:')) {
    const rest = trimmed.slice('interface:'.length).trim();
    const slash = rest.indexOf('/');
    if (slash <= 0 || slash === rest.length - 1) return null;
    const moduleId = rest.slice(0, slash);
    const interfaceId = rest.slice(slash + 1);
    return moduleId.isWellFormed() && interfaceId.isWellFormed()
      ? { kind: 'interface', moduleId, interfaceId }
      : null;
  }
  if (trimmed.startsWith('file:')) {
    const path = trimmed.slice('file:'.length).trim();
    return isSafeCatalogPath(path) ? { kind: 'file', path: normalizeDeclaredPath(path) } : null;
  }
  return null;
}

/** 解析节点或边锚点字符串；边锚点各段经 `encodeURIComponent` 编码以无歧义还原特殊字符，并拒绝嵌套 edge。 */
export function parseAnchorString(raw: string): NoteAnchorV1 | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('edge:')) {
    return parseNodeAnchorString(trimmed);
  }
  const rest = trimmed.slice('edge:'.length);
  const colonIdx = rest.indexOf(':');
  if (colonIdx <= 0) return null;
  const source = rest.slice(0, colonIdx);
  const body = rest.slice(colonIdx + 1);
  if (!body) return null;

  if (source === 'import') {
    if (body.includes('#')) return null;
    const arrowParts = body.split('->');
    if (arrowParts.length !== 2 || !arrowParts[0] || !arrowParts[1]) return null;
    let fromRaw: string;
    let toRaw: string;
    try {
      fromRaw = decodeURIComponent(arrowParts[0]);
      toRaw = decodeURIComponent(arrowParts[1]);
    } catch {
      return null;
    }
    const from = parseNodeAnchorString(fromRaw);
    const to = parseNodeAnchorString(toRaw);
    if (!from || !to || from.kind !== 'file' || to.kind !== 'file') return null;
    return { kind: 'edge', source: 'import', from, to };
  }

  if (source === 'formal' || source === 'dynamic') {
    const hashParts = body.split('#');
    if (hashParts.length !== 2 || !hashParts[0] || !hashParts[1]) return null;
    const arrowParts = hashParts[0].split('->');
    if (arrowParts.length !== 2 || !arrowParts[0] || !arrowParts[1]) return null;
    // 禁止未编码原始空白出现在持久化字符串段中（含空格的 key 必须由 encodeURIComponent 编码为 %20）。
    if (/\s/.test(arrowParts[0]) || /\s/.test(arrowParts[1]) || /\s/.test(hashParts[1])) {
      return null;
    }
    let fromRaw: string;
    let toRaw: string;
    let key: string;
    try {
      fromRaw = decodeURIComponent(arrowParts[0]);
      toRaw = decodeURIComponent(arrowParts[1]);
      key = decodeURIComponent(hashParts[1]);
    } catch {
      return null;
    }
    const from = parseNodeAnchorString(fromRaw);
    const to = parseNodeAnchorString(toRaw);
    if (!from || !to || !isSafeEdgeKey(key)) return null;
    return { kind: 'edge', source, from, to, key };
  }

  return null;
}

/** 格式化节点或边锚点为无歧义规范字符串。 */
export function formatAnchorString(anchor: NoteAnchorV1): string {
  switch (anchor.kind) {
    case 'module':
      return `module:${anchor.moduleId}`;
    case 'interface':
      return `interface:${anchor.moduleId}/${anchor.interfaceId}`;
    case 'file':
      return `file:${anchor.path}`;
    case 'edge': {
      const encFrom = encodeURIComponent(formatAnchorString(anchor.from));
      const encTo = encodeURIComponent(formatAnchorString(anchor.to));
      if (anchor.source === 'import') {
        return `edge:import:${encFrom}->${encTo}`;
      }
      return `edge:${anchor.source}:${encFrom}->${encTo}#${encodeURIComponent(anchor.key)}`;
    }
  }
}

function decodeNodeAnchor(value: unknown): NodeAnchorV1 | null {
  if (!isRecord(value)) return null;
  if (
    value['kind'] === 'module'
    && keysAre(value, ['kind', 'moduleId'])
    && isNonEmptyString(value['moduleId'])
    && value['moduleId'].isWellFormed()
  ) {
    return { kind: 'module', moduleId: value['moduleId'] };
  }
  if (
    value['kind'] === 'interface'
    && keysAre(value, ['kind', 'moduleId', 'interfaceId'])
    && isNonEmptyString(value['moduleId'])
    && value['moduleId'].isWellFormed()
    && isNonEmptyString(value['interfaceId'])
    && value['interfaceId'].isWellFormed()
  ) {
    return { kind: 'interface', moduleId: value['moduleId'], interfaceId: value['interfaceId'] };
  }
  if (
    value['kind'] === 'file'
    && keysAre(value, ['kind', 'path'])
    && typeof value['path'] === 'string'
    && isSafeCatalogPath(value['path'])
  ) {
    return { kind: 'file', path: normalizeDeclaredPath(value['path']) };
  }
  return null;
}

/** 统一解析并校验 `flow.steps`（供解码器、服务写入口与工具层共用，校验非空、键集合、类型与邻接连续性）。 */
export function normalizeAndValidateFlowSteps(
  rawSteps: unknown,
  opts: { allowStringVia?: boolean; strictJsonKeys?: boolean } = {},
): { ok: true; steps: NoteFlowStepV1[] } | { ok: false; reason: string } {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return { ok: false, reason: 'steps must be a non-empty array' };
  }
  const decodedSteps: NoteFlowStepV1[] = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const item = rawSteps[i];
    if (!isRecord(item) || !keysAre(item, ['via'], ['label'])) {
      return { ok: false, reason: `invalid step at index ${i}` };
    }
    const rawVia = item['via'];
    const via =
      opts.allowStringVia && typeof rawVia === 'string'
        ? parseAnchorString(rawVia)
        : decodeNoteAnchor(rawVia);
    if (!via || via.kind !== 'edge') {
      return { ok: false, reason: `step[${i}].via must be a valid edge anchor` };
    }
    let label: string | undefined;
    const hasLabel = opts.strictJsonKeys
      ? Object.hasOwn(item, 'label')
      : Object.hasOwn(item, 'label') && item['label'] !== undefined;
    if (hasLabel) {
      if (!isNonEmptyString(item['label'])) {
        return { ok: false, reason: `step[${i}].label must be a non-empty string` };
      }
      label = item['label'];
    }
    if (i > 0) {
      const prevTo = formatAnchorString(decodedSteps[i - 1]!.via.to);
      const curFrom = formatAnchorString(via.from);
      if (prevTo !== curFrom) {
        return {
          ok: false,
          reason: `step[${i - 1}].via.to (${prevTo}) must match step[${i}].via.from (${curFrom})`,
        };
      }
    }
    decodedSteps.push({ via, ...(label !== undefined ? { label } : {}) });
  }
  return { ok: true, steps: decodedSteps };
}

/** 结构化校验并解码节点或边锚点对象（禁止嵌套 edge）。 */
export function decodeNoteAnchor(value: unknown): NoteAnchorV1 | null {
  if (!isRecord(value)) return null;
  if (value['kind'] !== 'edge') {
    return decodeNodeAnchor(value);
  }
  const source = value['source'];
  if (source === 'import') {
    if (!keysAre(value, ['kind', 'source', 'from', 'to'])) return null;
    const from = decodeNodeAnchor(value['from']);
    const to = decodeNodeAnchor(value['to']);
    if (!from || !to || from.kind !== 'file' || to.kind !== 'file') return null;
    return { kind: 'edge', source: 'import', from, to };
  }
  if (source === 'formal' || source === 'dynamic') {
    if (!keysAre(value, ['kind', 'source', 'from', 'to', 'key'])) return null;
    const from = decodeNodeAnchor(value['from']);
    const to = decodeNodeAnchor(value['to']);
    if (!from || !to || !isSafeEdgeKey(value['key'])) return null;
    return { kind: 'edge', source, from, to, key: value['key'] };
  }
  return null;
}

export function encodeNoteFile(note: NoteHeaderV1 & { body: string }): Uint8Array {
  const payload: { [key: string]: JsonValue } = {
    anchor: note.anchor as unknown as JsonValue,
    extraAnchors: note.extraAnchors as unknown as JsonValue,
    kind: note.kind,
    topic: note.topic,
    conclusion: note.conclusion,
    basisFiles: [...note.basisFiles].sort(compareAscii),
  };
  // 仅当新元数据显式存在时才写入，保证旧格式笔记序列化结果字节级兼容。
  if (note.trustState !== undefined) payload['trustState'] = note.trustState;
  if (note.updatedBy !== undefined) payload['updatedBy'] = note.updatedBy;
  if (note.updatedAt !== undefined) payload['updatedAt'] = note.updatedAt;
  if (note.supersedes !== undefined) payload['supersedes'] = note.supersedes;
  if (note.verifiedBy !== undefined) payload['verifiedBy'] = note.verifiedBy;
  if (note.docOrder !== undefined) payload['docOrder'] = note.docOrder;
  if (note.basisPolicy !== undefined) payload['basisPolicy'] = note.basisPolicy;
  if (note.steps !== undefined) {
    payload['steps'] = note.steps.map(step => ({
      via: step.via as unknown as JsonValue,
      ...(step.label !== undefined ? { label: step.label } : {}),
    }));
  }
  if (note.basisHashes !== undefined) {
    const keys = Object.keys(note.basisHashes).sort(compareAscii);
    if (keys.length > 0) {
      const sortedHashes: { [key: string]: JsonValue } = {};
      for (const k of keys) {
        const val = note.basisHashes[k];
        if (val !== undefined) setOwnDictProp(sortedHashes, k, val);
      }
      payload['basisHashes'] = sortedHashes;
    }
  }
  if (note.basisSymbolDigests !== undefined) {
    const filePaths = Object.keys(note.basisSymbolDigests).sort(compareAscii);
    const sortedFiles: { [pathKey: string]: JsonValue } = {};
    for (const fp of filePaths) {
      const symMap = note.basisSymbolDigests[fp];
      if (!symMap) continue;
      const symNames = Object.keys(symMap).sort(compareAscii);
      if (symNames.length === 0) continue;
      const sortedSyms: { [symKey: string]: JsonValue } = {};
      for (const sn of symNames) {
        const digest = symMap[sn];
        if (digest !== undefined) {
          setOwnDictProp(sortedSyms, sn, digest);
        }
      }
      if (Object.keys(sortedSyms).length > 0) {
        setOwnDictProp(sortedFiles, fp, sortedSyms);
      }
    }
    if (Object.keys(sortedFiles).length > 0) {
      payload['basisSymbolDigests'] = sortedFiles;
    }
  }

  const headerJson = canonicalPrettyJson(payload);
  const text = `${NOTE_FORMAT_LINE}\n${headerJson}---\n${note.body}`;
  return new TextEncoder().encode(text);
}

export function decodeNoteFile(relPath: string, bytes: Uint8Array): NoteFileV1 | string {
  const parsedPath = noteRefFromFilePath(relPath);
  if (!parsedPath) {
    return `${relPath}: note path must match .workbench/notes/<bucket>/<noteId>.md`;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return `${relPath}: note is not valid UTF-8`;
  }
  const firstBreak = text.indexOf('\n');
  if (firstBreak < 0) return `${relPath}: missing format header line`;
  const firstLine = text.slice(0, firstBreak).replace(/\r$/, '');
  if (firstLine !== NOTE_FORMAT_LINE) {
    return `${relPath}: first line must be "${NOTE_FORMAT_LINE}"`;
  }
  const rest = text.slice(firstBreak + 1);
  const sepIndex = rest.indexOf('\n---\n');
  const sepCrlf = sepIndex < 0 ? rest.indexOf('\r\n---\r\n') : -1;
  let headerRaw: string;
  let body: string;
  if (sepIndex >= 0) {
    headerRaw = rest.slice(0, sepIndex);
    body = rest.slice(sepIndex + '\n---\n'.length);
  } else if (sepCrlf >= 0) {
    headerRaw = rest.slice(0, sepCrlf);
    body = rest.slice(sepCrlf + '\r\n---\r\n'.length);
  } else {
    return `${relPath}: missing header/body delimiter "---"`;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(headerRaw);
  } catch {
    return `${relPath}: invalid JSON in note header`;
  }
  if (
    !isRecord(parsed)
    || !keysAre(
      parsed,
      ['anchor', 'extraAnchors', 'kind', 'topic', 'conclusion', 'basisFiles'],
      [
        'trustState',
        'updatedBy',
        'updatedAt',
        'supersedes',
        'verifiedBy',
        'docOrder',
        'basisPolicy',
        'steps',
        'basisHashes',
        'basisSymbolDigests',
      ],
    )
  ) {
    return `${relPath}: note header missing required keys or contains unknown keys`;
  }
  const anchor = decodeNoteAnchor(parsed['anchor']);
  if (!anchor) return `${relPath}: invalid primary anchor`;
  if (!Array.isArray(parsed['extraAnchors'])) return `${relPath}: extraAnchors must be an array`;
  const extraAnchors: NoteAnchorV1[] = [];
  for (const extra of parsed['extraAnchors']) {
    const decoded = decodeNoteAnchor(extra);
    if (!decoded) return `${relPath}: invalid extra anchor`;
    extraAnchors.push(decoded);
  }
  const kind = parsed['kind'];
  if (typeof kind !== 'string' || !VALID_NOTE_KINDS.has(kind)) {
    return `${relPath}: unsupported note kind`;
  }
  const topic = parsed['topic'];
  const conclusion = parsed['conclusion'];
  if (!isNonEmptyString(topic) || !isNonEmptyString(conclusion)) {
    return `${relPath}: topic and conclusion must be non-empty`;
  }
  if (!Array.isArray(parsed['basisFiles']) || !parsed['basisFiles'].every(p => typeof p === 'string' && isSafeCatalogPath(p))) {
    return `${relPath}: basisFiles must be valid relative paths`;
  }

  let trustState: NoteTrustState | undefined;
  if (Object.hasOwn(parsed, 'trustState')) {
    if (parsed['trustState'] !== 'observed' && parsed['trustState'] !== 'verified') {
      return `${relPath}: trustState must be "observed" or "verified"`;
    }
    trustState = parsed['trustState'];
  }

  let updatedBy: string | undefined;
  if (Object.hasOwn(parsed, 'updatedBy')) {
    if (!isNonEmptyString(parsed['updatedBy'])) {
      return `${relPath}: updatedBy must be a non-empty string`;
    }
    updatedBy = parsed['updatedBy'];
  }

  let updatedAt: string | undefined;
  if (Object.hasOwn(parsed, 'updatedAt')) {
    if (typeof parsed['updatedAt'] !== 'string' || !isValidIsoTimestamp(parsed['updatedAt'])) {
      return `${relPath}: updatedAt must be a valid ISO-8601 timestamp`;
    }
    updatedAt = parsed['updatedAt'];
  }

  let supersedes: string | undefined;
  if (Object.hasOwn(parsed, 'supersedes')) {
    if (typeof parsed['supersedes'] !== 'string' || !isSafeNoteIdSegment(parsed['supersedes'])) {
      return `${relPath}: supersedes must be a safe noteId`;
    }
    supersedes = parsed['supersedes'];
  }

  let verifiedBy: string | undefined;
  if (Object.hasOwn(parsed, 'verifiedBy')) {
    if (!isNonEmptyString(parsed['verifiedBy'])) {
      return `${relPath}: verifiedBy must be a non-empty string`;
    }
    verifiedBy = parsed['verifiedBy'];
  }

  let docOrder: number | undefined;
  if (Object.hasOwn(parsed, 'docOrder')) {
    const rawOrder = parsed['docOrder'];
    if (typeof rawOrder !== 'number' || !Number.isSafeInteger(rawOrder) || rawOrder < 0) {
      return `${relPath}: docOrder must be a non-negative safe integer`;
    }
    docOrder = rawOrder;
  }

  let basisPolicy: NoteBasisPolicy | undefined;
  if (Object.hasOwn(parsed, 'basisPolicy')) {
    if (parsed['basisPolicy'] !== 'content' && parsed['basisPolicy'] !== 'export-contract') {
      return `${relPath}: basisPolicy must be "content" or "export-contract"`;
    }
    basisPolicy = parsed['basisPolicy'];
  }

  let steps: NoteFlowStepV1[] | undefined;
  if (Object.hasOwn(parsed, 'steps')) {
    if (kind !== 'flow') {
      return `${relPath}: steps is only allowed when kind is "flow"`;
    }
    const validatedSteps = normalizeAndValidateFlowSteps(parsed['steps'], { strictJsonKeys: true });
    if (!validatedSteps.ok) {
      return `${relPath}: ${validatedSteps.reason}`;
    }
    steps = validatedSteps.steps;
  }

  let basisHashes: Record<string, string> | undefined;
  if (Object.hasOwn(parsed, 'basisHashes')) {
    const rawHashes = parsed['basisHashes'];
    if (!isRecord(rawHashes)) {
      return `${relPath}: basisHashes must be a JSON object`;
    }
    const validated: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHashes)) {
      if (!isSafeCatalogPath(k) || typeof v !== 'string' || !SHA_HEX_PATTERN.test(v)) {
        return `${relPath}: invalid basisHashes entry "${k}"`;
      }
      setOwnDictProp(validated, k, v);
    }
    basisHashes = validated;
  }

  let basisSymbolDigests: Record<string, Record<string, string>> | undefined;
  if (Object.hasOwn(parsed, 'basisSymbolDigests')) {
    const rawSymFiles = parsed['basisSymbolDigests'];
    if (!isRecord(rawSymFiles)) {
      return `${relPath}: basisSymbolDigests must be a JSON object`;
    }
    const validatedFiles: Record<string, Record<string, string>> = {};
    for (const [fp, rawSymMap] of Object.entries(rawSymFiles)) {
      if (!isSafeCatalogPath(fp) || !isRecord(rawSymMap)) {
        return `${relPath}: invalid basisSymbolDigests entry "${fp}"`;
      }
      const validatedSyms: Record<string, string> = {};
      if (Object.hasOwn(rawSymMap, '*')) {
        const keys = Object.keys(rawSymMap);
        const digest = rawSymMap['*'];
        if (keys.length !== 1 || typeof digest !== 'string' || !/^surf1:[0-9a-f]{16}$/.test(digest)) {
          return `${relPath}: invalid symbol digest "${fp}#*"`;
        }
        setOwnDictProp(validatedSyms, '*', digest);
      } else {
        for (const [symName, digest] of Object.entries(rawSymMap)) {
          if (!symName || typeof digest !== 'string' || !/^sig1:[0-9a-f]{16}$/.test(digest)) {
            return `${relPath}: invalid symbol digest "${fp}#${symName}"`;
          }
          setOwnDictProp(validatedSyms, symName, digest);
        }
      }
      setOwnDictProp(validatedFiles, fp, validatedSyms);
    }
    basisSymbolDigests = validatedFiles;
  }

  return {
    id: parsedPath.noteId,
    bucket: parsedPath.bucket,
    anchor,
    extraAnchors,
    kind: kind as NoteKindV1,
    topic,
    conclusion,
    basisFiles: [...parsed['basisFiles']],
    ...(trustState !== undefined ? { trustState } : {}),
    ...(updatedBy !== undefined ? { updatedBy } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(verifiedBy !== undefined ? { verifiedBy } : {}),
    ...(docOrder !== undefined ? { docOrder } : {}),
    ...(basisPolicy !== undefined ? { basisPolicy } : {}),
    ...(steps !== undefined ? { steps } : {}),
    ...(basisHashes !== undefined ? { basisHashes } : {}),
    ...(basisSymbolDigests !== undefined ? { basisSymbolDigests } : {}),
    body,
  };
}

/**
 * Iterative Tarjan SCC over declared module edges to detect dependency cycles.
 */
export function detectModuleCycles(
  moduleIds: readonly string[],
  edges: readonly { from: string; to: string }[],
): string[][] {
  const ids = [...new Set(moduleIds)].sort(compareAscii);
  const adj = new Map<string, string[]>();
  for (const id of ids) adj.set(id, []);
  for (const edge of edges) {
    if (!adj.has(edge.from) || !adj.has(edge.to)) continue;
    adj.get(edge.from)!.push(edge.to);
  }
  for (const [id, targets] of adj) {
    adj.set(id, [...new Set(targets)].sort(compareAscii));
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  for (const root of ids) {
    if (indices.has(root)) continue;
    const frames: { node: string; cursor: number }[] = [{ node: root, cursor: 0 }];
    indices.set(root, index);
    lowlink.set(root, index);
    index += 1;
    stack.push(root);
    onStack.add(root);

    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      const neighbors = adj.get(top.node) ?? [];
      if (top.cursor < neighbors.length) {
        const next = neighbors[top.cursor]!;
        top.cursor += 1;
        if (!indices.has(next)) {
          indices.set(next, index);
          lowlink.set(next, index);
          index += 1;
          stack.push(next);
          onStack.add(next);
          frames.push({ node: next, cursor: 0 });
        } else if (onStack.has(next)) {
          lowlink.set(top.node, Math.min(lowlink.get(top.node)!, indices.get(next)!));
        }
        continue;
      }

      frames.pop();
      if (frames.length > 0) {
        const parent = frames[frames.length - 1]!;
        lowlink.set(parent.node, Math.min(lowlink.get(parent.node)!, lowlink.get(top.node)!));
      }

      if (lowlink.get(top.node) === indices.get(top.node)) {
        const component: string[] = [];
        while (stack.length > 0) {
          const popped = stack.pop()!;
          onStack.delete(popped);
          component.push(popped);
          if (popped === top.node) break;
        }
        if (component.length > 1) {
          cycles.push(component.sort(compareAscii));
        } else if (component.length === 1) {
          const single = component[0]!;
          if ((adj.get(single) ?? []).includes(single)) {
            cycles.push([single]);
          }
        }
      }
    }
  }

  return cycles.sort((a, b) => compareAscii(a[0]!, b[0]!));
}

export function buildAdoptedArchitecture(
  arch: ArchitectureFileV1,
  moduleEntries: readonly { path: string; module: ModuleFileV1 }[],
): { catalog: AdoptedArchitectureV1; conflicts: KnowledgeConflictV1[] } {
  const conflicts: KnowledgeConflictV1[] = [];
  const byId = new Map<string, { path: string; module: ModuleFileV1 }[]>();
  for (const entry of moduleEntries) {
    const list = byId.get(entry.module.id) ?? [];
    list.push(entry);
    byId.set(entry.module.id, list);
  }

  const uniqueModules: ModuleFileV1[] = [];
  for (const [moduleId, list] of [...byId.entries()].sort((a, b) => compareAscii(a[0], b[0]))) {
    if (list.length > 1) {
      conflicts.push({
        kind: 'duplicate_module_id',
        moduleIds: [moduleId],
        paths: list.map(i => i.path).sort(compareAscii),
        reason: `duplicate module id "${moduleId}"`,
      });
    }
    uniqueModules.push(list[0]!.module);
  }

  const knownIds = new Set(uniqueModules.map(m => m.id));
  for (const declaredId of arch.modules) {
    if (!knownIds.has(declaredId)) {
      conflicts.push({
        kind: 'module_without_file',
        moduleIds: [declaredId],
        paths: [ARCHITECTURE_FILE_PATH],
        reason: `architecture lists module "${declaredId}" without a module file`,
      });
    }
  }

  const dependencies: { from: string; to: string; reason: string }[] = [...arch.crossWorkspace.dependsOn];
  const containment: { parent: string; child: string }[] = [...arch.crossWorkspace.contains];

  for (const mod of uniqueModules) {
    for (const dep of mod.dependsOn) {
      dependencies.push({ from: mod.id, to: dep.to, reason: dep.reason });
    }
    for (const child of mod.contains ?? []) {
      containment.push({ parent: mod.id, child });
    }
  }

  const pathOwners = new Map<string, { moduleId: string; path: string }[]>();
  for (const entry of moduleEntries) {
    for (const p of entry.module.paths) {
      const normalized = normalizeDeclaredPath(p);
      const owners = pathOwners.get(normalized) ?? [];
      owners.push({ moduleId: entry.module.id, path: entry.path });
      pathOwners.set(normalized, owners);
    }
  }
  for (const [declaredPath, owners] of pathOwners) {
    const distinctIds = [...new Set(owners.map(o => o.moduleId))].sort(compareAscii);
    if (distinctIds.length > 1) {
      conflicts.push({
        kind: 'path_claimed_by_two_modules',
        moduleIds: distinctIds,
        paths: [...new Set(owners.map(o => o.path))].sort(compareAscii),
        reason: `path "${declaredPath}" claimed by multiple modules: ${distinctIds.join(', ')}`,
      });
    }
  }

  for (const dep of dependencies) {
    if (!knownIds.has(dep.from) || !knownIds.has(dep.to)) {
      const missing = !knownIds.has(dep.from) ? dep.from : dep.to;
      conflicts.push({
        kind: 'dangling_reference',
        moduleIds: [dep.from, dep.to],
        paths: [ARCHITECTURE_FILE_PATH],
        reason: `dependency ${dep.from} -> ${dep.to} references unknown module "${missing}"`,
      });
    }
  }

  const cycles = detectModuleCycles(
    uniqueModules.map(m => m.id),
    dependencies,
  );
  for (const cycle of cycles) {
    conflicts.push({
      kind: 'cycle',
      moduleIds: cycle,
      paths: [ARCHITECTURE_FILE_PATH],
      reason: `formal dependency cycle: ${cycle.join(' <-> ')}`,
    });
  }

  return {
    catalog: {
      modules: uniqueModules,
      dependencies,
      containment,
      requireDag: true,
    },
    conflicts,
  };
}
