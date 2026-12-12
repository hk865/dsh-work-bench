/**
 * `@dsh-workbench/workbench-ui` 薄装配入口（React 19 SPA 静态目录注入 + 向后兼容导出）。
 *
 * 将本地 Vite 构建产物目录（`dist/client`）注入 `@dsh-workbench/workbench-server`，
 * 同时向后兼容地重导出 `@dsh-workbench/workbench-contracts` 与 `@dsh-workbench/workbench-server` 的公开接口。
 */
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import {
  apply as applyWorkbenchServer,
  type WorkbenchUiConfig,
  startStandaloneWorkbenchServer as startStandaloneServerBase,
  type StandaloneServerOptions,
  type StandaloneWorkbenchServer,
} from '@dsh-workbench/workbench-server';

export const name = 'dsh-workbench-ui';

/** 解析编译后或源码态下的前端 Vite 构建目录（`dist/client`）。 */
export function resolveDefaultPublicDir(): string {
  return fileURLToPath(new URL('../dist/client', import.meta.url));
}

/**
 * Cordis 插件激活函数：自动注入 `workbench-ui` 的 `dist/client` 静态目录并委托给 `@dsh-workbench/workbench-server`。
 */
export function apply(ctx: Context, config: Partial<WorkbenchUiConfig> = {}): void {
  const resolvedWebDir = config.webDir || config.publicDir || resolveDefaultPublicDir();
  applyWorkbenchServer(ctx, {
    ...config,
    webDir: resolvedWebDir,
  });
}

/**
 * 启动独立工作台 HTTP + SSE 服务器，默认挂载 `workbench-ui` 构建出的前端静态资源目录。
 */
export function startStandaloneWorkbenchServer(
  options: StandaloneServerOptions = {},
): Promise<StandaloneWorkbenchServer> {
  const resolvedWebDir = options.webDir ?? options.publicDir ?? resolveDefaultPublicDir();
  return startStandaloneServerBase({
    ...options,
    webDir: resolvedWebDir,
  });
}

export * from '@dsh-workbench/workbench-contracts';
export * from '@dsh-workbench/workbench-server';
