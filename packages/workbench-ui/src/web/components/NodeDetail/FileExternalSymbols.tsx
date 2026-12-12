import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { useCoreQuery } from '../../api/hooks.js';
import { Icon } from '../Icon/index.js';

export type ExternalSymbolRefSite = {
  path: string;
  line: number;
};

export type ExternalSymbolRow = {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  signature: string;
  refCount: number;
  referencedBy: ExternalSymbolRefSite[];
};

export type FileExternalSymbolsRead = {
  status: 'ready' | 'unsupported' | 'not_found';
  path: string;
  language: string;
  totalExports: number;
  importerCount: number;
  unreferencedExportCount: number;
  symbols: ExternalSymbolRow[];
};

const KIND_WORD: Record<string, string> = {
  function: 'fn',
  class: 'class',
  interface: 'iface',
  type: 'type',
  enum: 'enum',
  const: 'const',
  default: 'default',
  reexport: 'reexp',
};

/** 延迟读取单个文件的“被外部引用的公开符号”清单（静态分析结果随文件/架构更新自动失效）。 */
export function useFileExternalSymbols(scope: CoreScope | null, filePath: string | null | undefined) {
  const trimmed = (filePath ?? '').trim();
  return useCoreQuery<FileExternalSymbolsRead>(
    scope,
    'files/external-symbols',
    { path: trimmed },
    { enabled: scope !== null && trimmed !== '' },
  );
}

/** 渲染“被外部引用的公开符号”可折叠内容体：概括统计 + 符号签名/行号 + 可点击外部引用文件。 */
export function FileExternalSymbolsBody({
  data,
  loading,
  error,
  onOpenFile,
}: {
  data: FileExternalSymbolsRead | undefined;
  loading: boolean;
  error: unknown;
  onOpenFile?: ((path: string) => void) | undefined;
}) {
  if (loading && !data) {
    return <p className="ext-sym-note">正在统计被外部引用的公开符号…</p>;
  }
  if (error) {
    return <p className="ext-sym-note tx-failed">暂时无法读取外部符号引用</p>;
  }
  if (!data || data.status === 'not_found') {
    return <p className="ext-sym-note">未找到该源码文件的外部引用信息</p>;
  }
  if (data.status === 'unsupported') {
    return <p className="ext-sym-note">该文件类型暂不支持符号级外部引用分析</p>;
  }
  if (data.symbols.length === 0) {
    return (
      <p className="ext-sym-note">
        {data.totalExports === 0
          ? '该文件没有公开导出符号'
          : `共 ${data.totalExports} 个导出符号，当前均未被其他文件直接引用`}
      </p>
    );
  }

  return (
    <div className="ext-sym-wrap">
      <p className="ext-sym-note">
        共 {data.totalExports} 个导出，{data.symbols.length} 个被 {data.importerCount} 个外部文件引用
        {data.unreferencedExportCount > 0 ? `（隐藏 ${data.unreferencedExportCount} 个仅内部/未引用项）` : ''}
      </p>
      <ul className="ext-sym-list">
        {data.symbols.map((sym) => (
          <li key={sym.name} className="ext-sym-item">
            <div className="ext-sym-top">
              <span className="ext-sym-kind">{KIND_WORD[sym.kind] ?? sym.kind}</span>
              <code className="ext-sym-name" title={sym.signature}>{sym.name}</code>
              <span className="ext-sym-meta num">
                L{sym.startLine}{sym.endLine > sym.startLine ? `–${sym.endLine}` : ''} · ×{sym.refCount}
              </span>
            </div>
            {sym.signature ? (
              <div className="ext-sym-sig ellipsis" title={sym.signature}>{sym.signature}</div>
            ) : null}
            <div className="ext-sym-refs">
              {sym.referencedBy.map((site, idx) => {
                const base = site.path.split('/').pop() ?? site.path;
                const label = `${base}:${site.line}`;
                return onOpenFile ? (
                  <button
                    key={`${site.path}:${site.line}:${idx}`}
                    type="button"
                    className="ext-sym-ref is-link"
                    title={`${site.path}:${site.line}`}
                    onClick={() => onOpenFile(site.path)}
                  >
                    {label}
                  </button>
                ) : (
                  <span key={`${site.path}:${site.line}:${idx}`} className="ext-sym-ref" title={`${site.path}:${site.line}`}>
                    {label}
                  </span>
                );
              })}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 架构详情右侧栏使用的默认收起 `<details className="d-part">` 折叠块。 */
export function FileExternalSymbolsPart({
  scope,
  filePath,
  onOpenFile,
}: {
  scope: CoreScope | null;
  filePath: string;
  onOpenFile?: ((path: string) => void) | undefined;
}) {
  const q = useFileExternalSymbols(scope, filePath);
  const count = q.data?.symbols.length ?? 0;
  return (
    <details className="d-part ov-ext-sym">
      <summary>
        <Icon name="chevDown" size="xs" />
        <span>被外部引用的符号</span>
        <span className="num">{count}</span>
      </summary>
      <FileExternalSymbolsBody
        data={q.data}
        loading={q.isLoading}
        error={q.error}
        onOpenFile={onOpenFile}
      />
    </details>
  );
}
