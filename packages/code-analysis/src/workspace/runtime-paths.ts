/**
 * 运行时路径解析：把 Python 解释器与 libclang 共享库的定位，从本机绝对路径
 * 收敛为「显式配置 → 环境变量 → 平台默认命令名 / 按平台自动探测」的确定性
 * 顺序，使同一份分发产物可以直接在 Linux / macOS / Windows 上运行。
 *
 * 本模块只做纯计算与只读探测（`existsSync`），不读取工作区、不写文件、
 * 不携带任何本机路径；所有调用点共享这一处真源。
 */
import { existsSync } from 'node:fs';

/** Linux 上常见的 libclang 安装位置，按优先级从新到旧探测。 */
const LINUX_LIBCLANG_CANDIDATES: readonly string[] = [
  '/usr/lib/llvm-19/lib/libclang.so.1',
  '/usr/lib/llvm-18/lib/libclang.so.1',
  '/usr/lib/llvm-17/lib/libclang.so.1',
  '/usr/lib/llvm-16/lib/libclang.so.1',
  '/usr/lib/x86_64-linux-gnu/libclang-19.so.1',
  '/usr/lib/x86_64-linux-gnu/libclang-18.so.1',
  '/usr/lib/x86_64-linux-gnu/libclang.so.1',
  '/usr/lib64/libclang.so.1',
];

/** macOS（Homebrew / Xcode Command Line Tools / 完整 Xcode）上的 libclang 位置。 */
const DARWIN_LIBCLANG_CANDIDATES: readonly string[] = [
  '/opt/homebrew/opt/llvm/lib/libclang.dylib',
  '/usr/local/opt/llvm/lib/libclang.dylib',
  '/Library/Developer/CommandLineTools/usr/lib/libclang.dylib',
  '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/lib/libclang.dylib',
];

/** 按平台给出默认 libclang 探测候选（仅作候选，命中与否由 `exists` 决定）。 */
function defaultLibclangCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): readonly string[] {
  if (platform === 'linux') return LINUX_LIBCLANG_CANDIDATES;
  if (platform === 'darwin') return DARWIN_LIBCLANG_CANDIDATES;
  if (platform === 'win32') {
    // Windows 以 LLVM 官方安装器的默认目录为准；ProgramFiles 可能没有设置。
    return [
      `${env.ProgramFiles ?? 'C:\\Program Files'}\\LLVM\\bin\\libclang.dll`,
      'C:\\Program Files\\LLVM\\bin\\libclang.dll',
    ];
  }
  return [];
}

/**
 * 解析 Python 解释器路径：
 * 1. 显式参数（插件配置 `pythonPath`）；
 * 2. 环境变量 `DSH_WORKBENCH_PYTHON`；
 * 3. 平台默认命令名：Windows 用 `python`，其余平台用 `python3`。
 * 绝不硬编码某个发行版的本机绝对路径。
 */
export function resolvePythonPath(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = explicitPath?.trim();
  if (explicit) return explicit;
  const configured = env.DSH_WORKBENCH_PYTHON?.trim();
  if (configured) return configured;
  return platform === 'win32' ? 'python' : 'python3';
}

/**
 * 解析 libclang 共享库路径：
 * 1. 显式参数（插件配置 `cppLibraryPath`）—— 调用方显式传入即原样返回，
 *    便于把无效路径交给既定协议报 unavailable/unsupported；
 * 2. 环境变量 `DSH_WORKBENCH_LIBCLANG`；
 * 3. 环境变量 `LIBCLANG_PATH`（libclang 生态通行变量）；
 * 4. 按平台顺序探测常见系统安装位置，命中第一个即返回；
 * 5. 全部未命中返回 `undefined`，由调用方给出 `unsupported` 结论。
 */
export function resolveLibclangPath(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = existsSync,
): string | undefined {
  const explicit = explicitPath?.trim();
  if (explicit) return explicit;
  const configured = env.DSH_WORKBENCH_LIBCLANG?.trim();
  if (configured) return configured;
  const fromLibclangPath = env.LIBCLANG_PATH?.trim();
  if (fromLibclangPath) return fromLibclangPath;
  for (const candidate of defaultLibclangCandidates(env, platform)) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/** Windows 环境变量白名单：命中后统一以大写规范键名输出。 */
const WINDOWS_ENV_WHITELIST = ['PATH', 'LANG', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT'] as const;

/** 按大小写不敏感方式读取 Windows 环境变量（先精确键，再忽略大小写匹配）。 */
function readWindowsEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (Object.hasOwn(env, key)) return env[key];
  const lower = key.toLowerCase();
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === lower) return env[name];
  }
  return undefined;
}

/**
 * 构造启动 Python 分析脚本的最小环境变量：
 * - 只保留 `PATH` / `LANG`（以及 Windows 必需的系统变量）；
 * - 绝不透传 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY` 等密钥或其它宿主变量；
 * - 缺少 `PATH` 时按平台填充安全默认值，保证子进程能找到解释器；
 * - 仅用 `trim()` 判断是否空白，绝不裁剪有效 `PATH` 值本身（保留首尾空格目录）；
 * - Windows 键名大小写不敏感，输出统一规范为大写键名。
 */
export function buildMinimalPythonEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const isWindows = platform === 'win32';
  const rawPath = isWindows ? readWindowsEnv(env, 'PATH') : env.PATH;
  const rawLang = isWindows ? readWindowsEnv(env, 'LANG') : env.LANG;
  const fallbackPath = isWindows
    ? 'C:\\Windows\\System32;C:\\Windows'
    : '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';
  const minimal: NodeJS.ProcessEnv = {
    // 保留原值（含首尾空格），只用 trim 判断是否为空。
    PATH: rawPath !== undefined && rawPath.trim() !== '' ? rawPath : fallbackPath,
    LANG: rawLang !== undefined && rawLang.trim() !== '' ? rawLang : 'C.UTF-8',
  };
  if (isWindows) {
    // Windows 上 Python 启动依赖这三个系统变量；仅当调用方环境中存在时透传。
    for (const key of WINDOWS_ENV_WHITELIST) {
      if (key === 'PATH' || key === 'LANG') continue;
      const value = readWindowsEnv(env, key);
      if (value !== undefined) minimal[key] = value;
    }
  }
  return minimal;
}

/**
 * 清理 PATH 条目：POSIX 原样保留（与 `buildMinimalPythonEnv` 完全一致，绝不裁剪首尾空格）；
 * 仅 Windows 去掉包裹双引号与首尾空白，便于拼接可执行文件候选。
 */
function cleanPathEntry(entry: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return entry;
  const trimmed = entry.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

/** Windows 可执行扩展名（来自大小写不敏感的 PATHEXT，缺省使用系统常见值）。 */
function windowsExecutableExtensions(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = readWindowsEnv(env, 'PATHEXT')?.trim();
  const parsed = (raw !== undefined && raw !== '' ? raw : '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map(ext => ext.trim())
    .filter(ext => ext.length > 0);
  return parsed.length > 0 ? parsed : ['.EXE'];
}

/** 按目标平台拼接目录与文件名（与当前宿主平台解耦，便于跨平台单测）。 */
function joinPlatformPath(dir: string, name: string, platform: NodeJS.Platform): string {
  const separator = platform === 'win32' ? '\\' : '/';
  const cleaned = dir.replace(/[\\/]+$/, '');
  return cleaned.length > 0 ? `${cleaned}${separator}${name}` : `${separator}${name}`;
}

/**
 * 解析可执行的 Python 解释器路径（用于缓存键与需要稳定身份的调用点）：
 * 1. 先由 `resolvePythonPath` 得到命令或路径；
 * 2. 含路径分隔符时原样返回（不调用 `realpathSync` 解开软链，以免破坏 Python venv 基于
 *    `argv[0]` / `pyvenv.cfg` 的隔离，并确保 `service.ts` 与 `native-single-file.ts` 幂等一致）；
 * 3. 裸命令名则遍历最小环境 `PATH` 的各个目录查找存在的执行文件
 *    （Windows 按 `PATHEXT` 依次尝试扩展名）；
 * 4. POSIX 且非自定义解释器时，若 `PATH` 未命中可检查系统 `/usr/bin/python3`；
 * 5. 均未命中时回退原命令名，保证调用方能给出明确的 spawn 失败信息。
 */
export function resolvePythonExecutable(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = existsSync,
): string {
  // 若已解析路径或显式路径在文件系统真实存在（含首尾空格的相对路径如 " bin/python3"），
  // 绝不裁剪其首尾空格，保证二次解析（如 service -> native-single-file）完全幂等。
  if (explicitPath !== undefined && explicitPath.trim() !== '' && /[\\/]/.test(explicitPath) && exists(explicitPath)) {
    return explicitPath;
  }
  const envPy = env.DSH_WORKBENCH_PYTHON;
  if (
    (explicitPath === undefined || explicitPath.trim() === '')
    && envPy !== undefined
    && envPy.trim() !== ''
    && /[\\/]/.test(envPy)
    && exists(envPy)
  ) {
    return envPy;
  }
  const command = resolvePythonPath(explicitPath, env, platform);
  if (/[\\/]/.test(command)) {
    return command;
  }
  const isWindows = platform === 'win32';
  const pathValue = buildMinimalPythonEnv(env, platform).PATH ?? '';
  const pathSeparator = isWindows ? ';' : ':';
  const extensions = isWindows ? windowsExecutableExtensions(env) : [''];
  const hasWindowsExtension = isWindows
    && extensions.some(ext => command.toLowerCase().endsWith(ext.toLowerCase()));
  for (const rawEntry of pathValue.split(pathSeparator)) {
    if (rawEntry === '') continue;
    const dir = cleanPathEntry(rawEntry, platform);
    if (dir.length === 0) continue;
    const names = isWindows && !hasWindowsExtension
      ? [command, ...extensions.map(ext => `${command}${ext}`)]
      : [command];
    for (const name of names) {
      const candidate = joinPlatformPath(dir, name, platform);
      if (exists(candidate)) return candidate;
    }
  }
  // 仅在未显式配置解释器时保留系统兜底，显式配置必须严格遵循调用方选择。
  const configured = Boolean(explicitPath?.trim() || env.DSH_WORKBENCH_PYTHON?.trim());
  if (!configured && !isWindows && exists('/usr/bin/python3')) return '/usr/bin/python3';
  return command;
}
