import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hash } from '@zy/core';
const exec = promisify(execFile);
let dir = '',
  server: Server | undefined;
afterEach(async () => {
  if (server) {
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
  }
  if (dir) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    dir = '';
  }
});
describe('built CLI with controlled model protocol fixture, not a real provider', () => {
  it('uses isolated candidates, explicit approval, real verification, repair limit and safe rollback', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'zy-cli-'));
    const root = path.join(dir, 'project');
    mkdirSync(root);
    writeFileSync(path.join(root, 'value.txt'), 'ok');
    writeFileSync(
      path.join(root, 'check.mjs'),
      "import {readFileSync}from'node:fs';if(readFileSync('value.txt','utf8')!=='ok')process.exit(2);console.log('verified');",
    );
    let nextValue = 'bad';
    let called = 0;
    server = createServer(async (req, res) => {
      let input = '';
      for await (const chunk of req) input += chunk;
      expect(JSON.parse(input).model).toBe('controlled-fixture');
      called++;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ files: { 'value.txt': nextValue } }) } }],
        }),
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const env = {
      ...process.env,
      MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MODEL_NAME: 'controlled-fixture',
      MODEL_API_KEY: 'ephemeral-fixture-not-real',
      MODEL_TIMEOUT_MS: '2000',
    };
    async function cli(args: string[], ok = true) {
      try {
        const r = await exec(process.execPath, ['toolchain/zy.mjs', ...args, '--project-root', root], {
          cwd: process.cwd(),
          env,
          timeout: 10000,
        });
        if (!ok) throw new Error('Expected CLI to reject: ' + args.join(' '));
        return r.stdout;
      } catch (e: any) {
        if (ok) throw e;
        return e.stderr as string;
      }
    }
    await cli(['init']);
    writeFileSync(
      path.join(root, '.zy', 'project.json'),
      JSON.stringify({
        schemaVersion: 1,
        checks: { test: { command: 'node', args: ['check.mjs'], timeoutMs: 1000 } },
      }),
    );
    const taskPath = path.join(dir, 'task.json');
    writeFileSync(
      taskPath,
      JSON.stringify({
        schemaVersion: 1,
        taskId: 'test-task',
        title: 'test',
        description: 'controlled fixture',
        acceptanceCriteria: [{ id: 'a', text: 'actual check' }],
        suggestedTasks: [],
        openQuestions: [],
        allowedFiles: ['value.txt'],
        contextFiles: [],
        checks: ['test'],
      }),
    );
    await cli(['doctor']);
    await cli(['context', taskPath]);
    await cli(['plan', taskPath]);
    expect(called).toBe(0);
    const draft = JSON.parse(await cli(['draft', taskPath]));
    expect(readFileSync(path.join(root, 'value.txt'), 'utf8')).toBe('ok');
    await cli(['diff', draft.runId]);
    async function approve(id: string) {
      const candidate = JSON.parse(
        readFileSync(path.join(root, '.zy', 'runs', id, 'candidate.json'), 'utf8'),
      );
      const review = path.join(dir, 'review.json');
      writeFileSync(
        review,
        JSON.stringify({
          schemaVersion: 1,
          runId: id,
          candidateHash: candidate.candidateHash,
          baselineHash: candidate.baselineHash,
          contextHash: candidate.contextHash,
          decision: 'approve',
          summary: 'fixture human review',
          findings: [],
        }),
      );
      await cli(['record-review', id, '--review', review, '--reviewer', 'test-operator']);
    }
    async function adopt(id: string) {
      await approve(id);
      expect(await cli(['apply', id], false)).toContain('--approve');
      const before = hash(readFileSync(path.join(root, 'value.txt')));
      await cli(['apply', id, '--approve', '--dry-run']);
      expect(hash(readFileSync(path.join(root, 'value.txt')))).toBe(before);
      await cli(['apply', id, '--approve']);
    }
    await adopt(draft.runId);
    expect(readFileSync(path.join(root, 'value.txt'), 'utf8')).toBe('bad');
    await cli(['verify', draft.runId], false);
    await cli(['handoff', draft.runId], false);
    nextValue = 'still-bad';
    const repair1 = JSON.parse(await cli(['repair', draft.runId]));
    await adopt(repair1.runId);
    await cli(['verify', repair1.runId], false);
    nextValue = 'also-bad';
    const repair2 = JSON.parse(await cli(['repair', repair1.runId]));
    await adopt(repair2.runId);
    await cli(['verify', repair2.runId], false);
    expect(await cli(['repair', repair2.runId], false)).toContain('REPAIR_LIMIT_REACHED');
    writeFileSync(path.join(root, 'value.txt'), 'later human modification');
    expect(await cli(['rollback', repair2.runId, '--approve'], false)).toContain('后续修改');
    writeFileSync(path.join(root, 'value.txt'), 'also-bad');
    await cli(['rollback', repair2.runId, '--approve']);
    expect(readFileSync(path.join(root, 'value.txt'), 'utf8')).toBe('still-bad');
    nextValue = 'ok';
    const success = JSON.parse(await cli(['draft', taskPath]));
    await adopt(success.runId);
    await cli(['verify', success.runId]);
    await cli(['handoff', success.runId]);
    const status = JSON.parse(await cli(['status', success.runId]));
    expect(status.status).toBe('handed_off');
    expect(called).toBe(4);
  }, 60000);
});
