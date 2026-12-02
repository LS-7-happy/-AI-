import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  cpSync,
  symlinkSync,
  existsSync,
  rmSync,
  mkdirSync,
  openSync,
  closeSync,
  lstatSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError, type ProjectConfig } from '@zy/contracts';
import { fingerprint, inside, now } from './index.js';

export function ensureZy(root: string) {
  const dir = path.join(root, '.zy');
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink())
    throw new AppError(422, 'PATH_OUTSIDE_ROOT', '.zy不能是链接');
  mkdirSync(dir, { recursive: true });
  return dir;
}
export function lockProject(root: string) {
  const lock = path.join(ensureZy(root), 'lock');
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch {
    throw new AppError(409, 'PROJECT_LOCKED', '项目正在操作；若进程异常退出，请人工核对后移除.zy/lock');
  }
  return () => {
    closeSync(fd);
    rmSync(lock, { force: true });
  };
}
export function snapshotProject(root: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zy-check-'));
  const target = path.join(dir, 'project');
  cpSync(root, target, {
    recursive: true,
    filter: (source) => {
      const rel = path.relative(root, source);
      return (
        !rel
          .split(path.sep)
          .some((p) =>
            [
              'node_modules',
              '.git',
              'dist',
              'coverage',
              '.npm-cache',
              'test-results',
              'playwright-report',
            ].includes(p),
          ) &&
        !inside(path.join(root, '.zy', 'runs'), source) &&
        source !== path.join(root, '.zy', 'lock')
      );
    },
  });
  if (existsSync(path.join(root, 'node_modules')))
    symlinkSync(
      path.join(root, 'node_modules'),
      path.join(target, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  return { root: target, dispose: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) };
}
function cleanEnvironment() {
  const result: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
  ])
    if (process.env[key]) result[key] = process.env[key];
  result.NODE_ENV = 'test';
  result.CI = '1';
  return result;
}
export async function executeCheck(
  root: string,
  definition: ProjectConfig['checks'][string],
  options: {
    signal?: AbortSignal;
    maxBytes?: number;
    onLog?: (stream: string, text: string) => void;
  } = {},
) {
  const startedAt = now(),
    maxBytes = options.maxBytes || 10485760;
  let bytes = 0,
    truncated = false,
    reason: string | null = null;
  const command = definition.command === 'node' ? process.execPath : definition.command;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command))
    throw new AppError(
      422,
      'VALIDATION_FAILED',
      'Windows检查请使用node可执行文件及JS入口，不直接执行.cmd/.bat',
    );
  const child = spawn(command, definition.args, {
    cwd: root,
    env: cleanEnvironment(),
    shell: false,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let killing: Promise<void> | null = null;
  const stop = () => {
    if (killing || !child.pid) return;
    killing = (async () => {
      if (process.platform === 'win32') {
        await new Promise<void>((resolve) => {
          const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          const deadline = setTimeout(() => {
            reason = 'interrupted';
            child.kill();
            killer.kill();
            resolve();
          }, 3000);
          killer.on('error', () => {
            clearTimeout(deadline);
            reason = 'interrupted';
            child.kill();
            resolve();
          });
          killer.on('close', (code) => {
            clearTimeout(deadline);
            if (code !== 0 && child.exitCode === null) {
              reason = 'interrupted';
              child.kill();
            }
            resolve();
          });
        });
      } else {
        try {
          process.kill(-child.pid!, 'SIGTERM');
        } catch {
          /* already exited */
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          /* group exited */
        }
      }
    })();
  };
  const abort = () => {
    reason = 'cancelled';
    stop();
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    reason = 'timed_out';
    stop();
  }, definition.timeoutMs);
  const emit = (stream: string, chunk: Buffer) => {
    const remaining = maxBytes - bytes;
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    const clipped = chunk.subarray(0, remaining);
    bytes += clipped.length;
    if (clipped.length < chunk.length) truncated = true;
    // Remove common credential assignments before persisting process output.
    const value = clipped
      .toString('utf8')
      .replace(
        /((?:api[_-]?key|authorization|password|token|secret)\s*[:=]\s*)[^\s,;]+/gi,
        '$1[REDACTED]',
      );
    for (let i = 0; i < value.length; i += 4000) options.onLog?.(stream, value.slice(i, i + 4000));
  };
  child.stdout.on('data', (data) => emit('stdout', data));
  child.stderr.on('data', (data) => emit('stderr', data));
  const result = await new Promise<{ exitCode: number | null; error?: string }>((resolve) => {
    child.on('error', (e) => resolve({ exitCode: null, error: e.message }));
    child.on('close', (code) => resolve({ exitCode: code }));
  });
  clearTimeout(timer);
  options.signal?.removeEventListener('abort', abort);
  if (killing) await killing;
  return {
    ...result,
    status: reason || (result.exitCode === 0 ? 'passed' : 'failed'),
    startedAt,
    finishedAt: now(),
    truncated,
    command: definition.command,
    args: definition.args,
  };
}
export async function verifyInSnapshot(
  root: string,
  checks: ProjectConfig['checks'],
  options: Parameters<typeof executeCheck>[2] = {},
) {
  const before = fingerprint(root),
    snapshot = snapshotProject(root),
    results: any[] = [];
  try {
    for (const [name, definition] of Object.entries(checks)) {
      if (options.signal?.aborted) break;
      const result = await executeCheck(snapshot.root, definition, options);
      results.push({ name, ...result });
      if (['cancelled', 'timed_out', 'interrupted'].includes(result.status)) break;
    }
  } finally {
    snapshot.dispose();
  }
  const after = fingerprint(root);
  return {
    fingerprint: before,
    stale: before !== after,
    results,
    status: results.some((v) => v.status === 'interrupted')
      ? 'interrupted'
      : options.signal?.aborted
        ? 'cancelled'
        : results.find((v) => ['timed_out', 'cancelled'].includes(v.status))?.status ||
          (results.length === Object.keys(checks).length && results.every((v) => v.status === 'passed')
            ? 'passed'
            : 'failed'),
  };
}
