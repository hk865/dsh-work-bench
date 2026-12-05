import { constants as fsConstants } from 'node:fs';
import { appendFile, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  ArchivedSessionReadError,
  MAX_ARCHIVED_HEADER_BYTES,
  readFirstJsonLineSafe,
  readSmallJsonFileSafe,
} from '../src/adapter/archived-session-read.js';
import { createDshArchivedSessionsSource } from '../src/adapter/archived-sessions.js';
import { WorkbenchHostAdapter } from '../src/adapter.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const openMock = vi.mocked(open);
const actualOpen = openMock.getMockImplementation()!;
const DIRECTORY_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
const FILE_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const tempDirs: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'workbench-archive-read-'));
  tempDirs.push(root);
  return root;
}

function useFinalHandle(handle: FileHandle): void {
  openMock.mockImplementation(async (...args) => (
    args[1] === FILE_OPEN_FLAGS ? handle : actualOpen(...args)
  ));
}

beforeEach(() => {
  openMock.mockReset();
  openMock.mockImplementation(actualOpen);
});

afterEach(async () => {
  openMock.mockReset();
  openMock.mockImplementation(actualOpen);
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('归档元信息单句柄安全读取', () => {
  it('逐级目录 fd 打开并拒绝文件/父目录符号链接，越界目标不会触发 open', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    const outsideFile = path.join(outside, 'meta.json');
    await writeFile(outsideFile, JSON.stringify({ sessionId: 'outside', cwd: root }));

    const link = path.join(root, 'meta.json');
    await symlink(outsideFile, link);
    await expect(readSmallJsonFileSafe(root, link)).rejects.toMatchObject({ code: 'symlink_blocked' });

    const callsAfterSymlink = openMock.mock.calls.length;
    await expect(readSmallJsonFileSafe(root, outsideFile)).rejects.toMatchObject({ code: 'outside_root' });
    expect(openMock).toHaveBeenCalledTimes(callsAfterSymlink);

    await mkdir(path.join(root, 'real'));
    await symlink(outside, path.join(root, 'parent-link'));
    await expect(readSmallJsonFileSafe(root, path.join(root, 'parent-link/meta.json')))
      .rejects.toMatchObject({ code: 'symlink_blocked' });

    const directoryCalls = openMock.mock.calls.filter(([, flags]) => flags === DIRECTORY_OPEN_FLAGS);
    const fileCalls = openMock.mock.calls.filter(([, flags]) => flags === FILE_OPEN_FLAGS);
    expect(directoryCalls.length).toBeGreaterThanOrEqual(3);
    expect(fileCalls).toHaveLength(1);
    expect(directoryCalls.every(([target]) => target === path.parse(root).root || String(target).startsWith('/proc/self/fd/'))).toBe(true);
    expect(fileCalls.every(([target]) => String(target).startsWith('/proc/self/fd/'))).toBe(true);
    expect(openMock.mock.calls.every(([, flags]) => typeof flags === 'number')).toBe(true);
  });

  it('小 JSON 只信任同一 FileHandle.stat()，并发追加仍严格有界且超限必须失败', async () => {
    const root = await makeRoot();
    const file = path.join(root, 'meta.json');
    await writeFile(file, '{}');
    const actualHandle = await open(file, 'r');
    const stat = await actualHandle.stat();
    let reads = 0;
    const growingHandle = {
      stat: async () => stat,
      read: async (buffer: Buffer, offset: number, length: number, position: number | null) => {
        reads += 1;
        await appendFile(file, 'x'.repeat(64 * 1024));
        const result = await actualHandle.read(buffer, offset, length, position);
        expect(result.bytesRead).toBeLessThanOrEqual(length);
        return result;
      },
      close: () => actualHandle.close(),
    } as unknown as FileHandle;
    useFinalHandle(growingHandle);

    await expect(readSmallJsonFileSafe(root, file, 16)).rejects.toMatchObject({ code: 'too_large' });
    expect(reads).toBe(1);
    expect(stat.size).toBe(2);
  });

  it('JSONL 首行严格受 maxBytes 约束，恰好达到上限且带换行时可读，空白必须失败', async () => {
    expect(MAX_ARCHIVED_HEADER_BYTES).toBe(8 * 1024);
    const root = await makeRoot();
    const file = path.join(root, 'session.v4.jsonl');
    const record = JSON.stringify({ sessionId: 's', cwd: root, archivedAt: '2026-12-01T00:00:00Z' });
    await writeFile(file, `${record}\n`);
    await expect(readFirstJsonLineSafe(root, file, Buffer.byteLength(record)))
      .resolves.toMatchObject({ sessionId: 's' });

    await writeFile(file, `${record}x\n`);
    await expect(readFirstJsonLineSafe(root, file, Buffer.byteLength(record)))
      .rejects.toMatchObject({ code: 'too_large' });
    await writeFile(file, 'x'.repeat(MAX_ARCHIVED_HEADER_BYTES + 1));
    await expect(readFirstJsonLineSafe(root, file)).rejects.toMatchObject({ code: 'too_large' });

    for (const blank of ['', ' \t\n']) {
      await writeFile(file, blank);
      await expect(readFirstJsonLineSafe(root, file)).rejects.toMatchObject({ code: 'invalid_json' });
    }
  });

  it('拒绝目录等非普通文件，并在小 JSON 超限时不做正文读取', async () => {
    const root = await makeRoot();
    const directory = path.join(root, 'directory');
    await mkdir(directory);
    await expect(readSmallJsonFileSafe(root, directory)).rejects.toMatchObject({ code: 'not_regular_file' });

    const file = path.join(root, 'meta.json');
    await writeFile(file, 'x'.repeat(1025));
    const actualHandle = await open(file, 'r');
    const statSpy = vi.spyOn(actualHandle, 'stat');
    const readSpy = vi.spyOn(actualHandle, 'read');
    useFinalHandle(actualHandle);

    await expect(readSmallJsonFileSafe(root, file, 1024)).rejects.toMatchObject({ code: 'too_large' });
    expect(statSpy).toHaveBeenCalledTimes(1);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('真实 FileHandle 的 EIO 必须传播 cause.code，并显式触发 readSpy', async () => {
    const root = await makeRoot();
    const file = path.join(root, 'meta.json');
    await writeFile(file, '{}');
    const actualHandle = await open(file, 'r');
    const eio = Object.assign(new Error('模拟磁盘读取错误'), { code: 'EIO' });
    const readSpy = vi.spyOn(actualHandle, 'read').mockRejectedValue(eio);
    useFinalHandle(actualHandle);

    let failure: unknown;
    try {
      await readSmallJsonFileSafe(root, file);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ArchivedSessionReadError);
    expect(failure).toMatchObject({ code: 'read_failed' });
    expect((failure as Error).cause).toMatchObject({ code: 'EIO' });
    expect(readSpy).toHaveBeenCalledTimes(1);
  });
});

describe('归档读取失败向 withoutArchivedAt 传播', () => {
  it('空白、非法结构、符号链接 Dirent 与 EIO 都产生诊断；部分扫描 atLeast 保持 0', async () => {
    const root = await makeRoot();
    const workspace = path.join(root, 'workspace');
    const dshHome = path.join(root, 'dsh-home');
    const outside = await makeRoot();
    await mkdir(workspace);
    const sessionDirs = [
      'good', 'missing', 'missing-duplicate', 'good-duplicate-missing', 'other-workspace',
      'broken', 'oversize', 'failed', 'blank-log', 'blank-meta', 'invalid-shape', 'non-archived', 'symlink-file',
    ];
    await Promise.all(sessionDirs.map(name => mkdir(path.join(dshHome, 'sessions', name), { recursive: true })));

    await writeFile(path.join(dshHome, 'sessions/good/meta.json'), JSON.stringify({
      sessionId: 'good', cwd: workspace, archivedAt: '2026-12-01T00:00:00Z',
    }));
    await writeFile(path.join(dshHome, 'sessions/missing/meta.json'), JSON.stringify({
      sessionId: 'missing', cwd: workspace, lifecycle: 'archived', createdAt: '2026-12-02T00:00:00Z',
    }));
    await writeFile(path.join(dshHome, 'sessions/missing-duplicate/meta.json'), JSON.stringify({
      sessionId: 'missing', cwd: workspace, lifecycle: 'archived',
    }));
    await writeFile(path.join(dshHome, 'sessions/good-duplicate-missing/meta.json'), JSON.stringify({
      sessionId: 'good', cwd: workspace, lifecycle: 'archived',
    }));
    await writeFile(path.join(dshHome, 'sessions/other-workspace/meta.json'), JSON.stringify({
      sessionId: 'other', cwd: outside, lifecycle: 'archived',
    }));
    await writeFile(path.join(dshHome, 'sessions/broken/meta.json'), '{"sessionId":');
    await writeFile(path.join(dshHome, 'sessions/oversize/meta.json'), 'x'.repeat(MAX_ARCHIVED_HEADER_BYTES + 1));
    await writeFile(path.join(dshHome, 'sessions/failed/meta.json'), '{}');
    await writeFile(path.join(dshHome, 'sessions/blank-log/session.v4.jsonl'), '');
    await writeFile(path.join(dshHome, 'sessions/blank-meta/meta.json'), '  \n');
    await writeFile(path.join(dshHome, 'sessions/invalid-shape/meta.json'), JSON.stringify({ foo: 'bar' }));
    await writeFile(path.join(dshHome, 'sessions/non-archived/meta.json'), JSON.stringify({
      sessionId: 'non-archived', cwd: workspace,
    }));
    await symlink(path.join(dshHome, 'sessions/good/meta.json'), path.join(dshHome, 'sessions/symlink-file/meta.json'));
    await symlink(outside, path.join(dshHome, 'sessions/symlink-dir'));

    const eio = Object.assign(new Error('模拟磁盘读取错误'), { code: 'EIO' });
    const readSpies: MockInstance[] = [];
    const failedFile = path.join(dshHome, 'sessions/failed/meta.json');
    openMock.mockImplementation(async (...args) => {
      const handle = await actualOpen(...args);
      if (args[1] === FILE_OPEN_FLAGS && await realpath(String(args[0])) === failedFile) {
        readSpies.push(vi.spyOn(handle, 'read').mockRejectedValue(eio));
      }
      return handle;
    });

    const source = createDshArchivedSessionsSource({ dshHome });
    const result = await source.listArchivedSessions(workspace);
    expect(result).toMatchObject({
      status: 'ready',
      incomplete: true,
      unreadableFileCount: 7,
      withoutArchivedAtCount: 1,
    });
    if (result.status !== 'ready') throw new Error('expected ready result');
    expect(result.sessions.map(s => s.sessionId)).toEqual(['good']);
    expect(result.readDiagnostics).toHaveLength(9);
    expect(result.readDiagnostics?.map(d => d.code).sort()).toEqual([
      'invalid_json', 'invalid_json', 'invalid_json', 'invalid_structure', 'invalid_structure',
      'read_failed', 'symlink_blocked', 'symlink_blocked', 'too_large',
    ]);
    expect(readSpies).toHaveLength(1);
    expect(readSpies[0]).toHaveBeenCalledTimes(1);

    const adapter = new WorkbenchHostAdapter({
      workspaces: [{ projectId: 'p', workspaceId: 'w', root: workspace }],
      archivedSessionsSource: source,
    });
    const response = await adapter.handleCorePost('lines/archived', {
      scope: { projectId: 'p', workspaceId: 'w' },
      input: {},
    });
    expect(response.httpStatus).toBe(200);
    const page = (response.body as {
      value: { withoutArchivedAt: { status: string; atLeast?: number; value?: number } };
    }).value;
    expect(page.withoutArchivedAt.status).toBe('partial');
    expect(page.withoutArchivedAt.atLeast).toBe(0);
    expect(page.withoutArchivedAt.value).toBeUndefined();
    expect(readSpies).toHaveLength(2);
    for (const readSpy of readSpies) expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it('无 archivedAt 记录叠加另一处损坏文件时 atLeast 为 0，且不高于完整扫描', async () => {
    const root = await makeRoot();
    const workspace = path.join(root, 'workspace');
    const dshHome = path.join(root, 'dsh-home');
    await mkdir(workspace);
    await mkdir(path.join(dshHome, 'sessions/missing'), { recursive: true });
    await mkdir(path.join(dshHome, 'sessions/broken'), { recursive: true });
    await writeFile(path.join(dshHome, 'sessions/missing/meta.json'), JSON.stringify({
      sessionId: 'missing', cwd: workspace, lifecycle: 'archived',
    }));
    const brokenFile = path.join(dshHome, 'sessions/broken/meta.json');
    await writeFile(brokenFile, 'not json');

    const readPage = async () => {
      const adapter = new WorkbenchHostAdapter({
        workspaces: [{ projectId: 'p', workspaceId: 'w', root: workspace }],
        archivedSessionsSource: createDshArchivedSessionsSource({ dshHome }),
      });
      const response = await adapter.handleCorePost('lines/archived', {
        scope: { projectId: 'p', workspaceId: 'w' },
        input: {},
      });
      expect(response.httpStatus).toBe(200);
      return (response.body as {
        value: { withoutArchivedAt: { status: string; atLeast?: number; value?: number } };
      }).value.withoutArchivedAt;
    };

    const partial = await readPage();
    expect(partial).toMatchObject({ status: 'partial', atLeast: 0 });
    expect(partial.value).toBeUndefined();

    await rm(brokenFile);
    const exact = await readPage();
    expect(exact).toEqual({ status: 'exact', value: 1 });
    expect(partial.atLeast!).toBeLessThanOrEqual(exact.value!);
  });

  it('同名 meta.json/session.v4.jsonl 目录必须显式诊断且不能被当作普通子目录', async () => {
    const root = await makeRoot();
    const workspace = path.join(root, 'workspace');
    const dshHome = path.join(root, 'dsh-home');
    await mkdir(workspace);
    await mkdir(path.join(dshHome, 'sessions/meta.json'), { recursive: true });
    await mkdir(path.join(dshHome, 'sessions/session.v4.jsonl'), { recursive: true });
    await mkdir(path.join(dshHome, 'sessions/good'), { recursive: true });
    await writeFile(path.join(dshHome, 'sessions/good/meta.json'), JSON.stringify({
      sessionId: 'good', cwd: workspace, archivedAt: '2026-12-01T00:00:00Z',
    }));

    const result = await createDshArchivedSessionsSource({ dshHome }).listArchivedSessions(workspace);
    expect(result).toMatchObject({ status: 'ready', incomplete: true, unreadableFileCount: 2 });
    if (result.status !== 'ready') throw new Error('expected ready result');
    expect(result.sessions.map(session => session.sessionId)).toEqual(['good']);
    expect(result.readDiagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: path.join(dshHome, 'sessions/meta.json'), code: 'not_regular_file' }),
      expect.objectContaining({ path: path.join(dshHome, 'sessions/session.v4.jsonl'), code: 'not_regular_file' }),
    ]));
  });

  it('扫描从文件系统根持有 fd 链，并拒绝 dshHome/sessions 中间符号链接', async () => {
    const root = await makeRoot();
    const workspace = path.join(root, 'workspace');
    const realHome = path.join(root, 'real-home');
    const linkedHome = path.join(root, 'linked-home');
    await mkdir(workspace);
    await mkdir(path.join(realHome, 'sessions/good'), { recursive: true });
    await writeFile(path.join(realHome, 'sessions/good/meta.json'), JSON.stringify({
      sessionId: 'good', cwd: workspace, archivedAt: '2026-12-01T00:00:00Z',
    }));
    await symlink(realHome, linkedHome);

    await expect(createDshArchivedSessionsSource({ dshHome: linkedHome }).listArchivedSessions(workspace))
      .resolves.toMatchObject({ status: 'unavailable' });

    openMock.mockClear();
    const result = await createDshArchivedSessionsSource({ dshHome: realHome }).listArchivedSessions(workspace);
    expect(result.status).toBe('ready');
    const directoryCalls = openMock.mock.calls.filter(([, flags]) => flags === DIRECTORY_OPEN_FLAGS);
    const fileCalls = openMock.mock.calls.filter(([, flags]) => flags === FILE_OPEN_FLAGS);
    expect(directoryCalls.length).toBeGreaterThanOrEqual(4);
    expect(directoryCalls.every(([target]) => target === path.parse(realHome).root || String(target).startsWith('/proc/self/fd/'))).toBe(true);
    expect(fileCalls).toHaveLength(1);
    expect(String(fileCalls[0]?.[0])).toMatch(/^\/proc\/self\/fd\/\d+\/meta\.json$/);
  });
});
