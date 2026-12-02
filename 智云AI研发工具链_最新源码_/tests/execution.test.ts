import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { safeFile, hash, fingerprint } from '@zy/core';
import { executeCheck } from '../packages/core/src/execution.js';
let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
describe('real process and filesystem boundaries', () => {
  it('records real exit codes and timeout', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'zy-exec-'));
    const passed = await executeCheck(dir, {
      command: 'node',
      args: ['-e', 'console.log("ok")'],
      timeoutMs: 1000,
    });
    expect(passed.status).toBe('passed');
    const fail = await executeCheck(dir, {
      command: 'node',
      args: ['-e', 'process.exit(2)'],
      timeoutMs: 1000,
    });
    expect(fail.exitCode).toBe(2);
    const timeout = await executeCheck(dir, {
      command: 'node',
      args: ['-e', 'setInterval(()=>{},1000)'],
      timeoutMs: 100,
    });
    expect(timeout.status).toBe('timed_out');
  });
  it('cancels actual process and truncates/redacts logs', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'zy-exec-'));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const result = await executeCheck(
      dir,
      { command: 'node', args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 5000 },
      { signal: controller.signal },
    );
    expect(result.status).toBe('cancelled');
    let logs = '';
    const output = await executeCheck(
      dir,
      {
        command: 'node',
        args: ['-e', 'console.log("password=private");console.log("x".repeat(10000))'],
        timeoutMs: 1000,
      },
      { maxBytes: 100, onLog: (_s, t) => (logs += t) },
    );
    expect(output.truncated).toBe(true);
    expect(logs).not.toContain('private');
  });
  it('rejects path traversal and junction while fingerprint includes uncommitted changes', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'zy-path-'));
    const root = path.join(dir, 'project'),
      outside = path.join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(path.join(root, 'text.txt'), 'one');
    writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    symlinkSync(outside, path.join(root, 'linked'), 'junction');
    expect(() => safeFile(root, '../outside/secret.txt')).toThrow();
    expect(() => safeFile(root, 'linked/secret.txt')).toThrow();
    rmSync(path.join(root, 'linked'));
    const old = fingerprint(root);
    writeFileSync(path.join(root, 'text.txt'), 'two');
    expect(fingerprint(root)).not.toBe(old);
    expect(hash('one')).not.toBe(hash('two'));
  });
});
