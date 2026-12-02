import { describe, it, expect, afterEach, vi } from 'vitest';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { fixture } from './helpers.js';
import { workOnce } from '../apps/worker/src/index.js';
import { taskSchema } from '@zy/contracts';
let f: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  f?.dispose();
  f = undefined;
});
function setup() {
  return (f = fixture());
}
it('keeps provider keys session-only and invokes the selected DeepSeek adapter', async () => {
  const f = setup();
  const user = await f.client('product'),
    other = await f.client('dev');
  const key = 'ephemeral-fixture-' + crypto.randomUUID();
  const saved = await user.call('put', '/model-connection', {
    provider: 'deepseek',
    model: 'deepseek-chat',
    apiKey: key,
  });
  expect(saved.status).toBe(200);
  expect(JSON.stringify(saved.body)).not.toContain(key);
  expect((await other.call('get', '/model-connection')).body.data.configured).toBe(false);
  expect(JSON.stringify(f.db.prepare('SELECT * FROM idempotency').all())).not.toContain(key);
  const project = (await user.call('post', '/workspaces/w/projects', { name: 'model adapter' })).body
    .data;
  const base = '/workspaces/w/projects/' + project.id;
  expect((await user.call('get', base + '/proposal-capabilities')).body.data.model.available).toBe(true);
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    expect(String(url)).toBe('https://api.deepseek.com/chat/completions');
    expect((options?.headers as any).Authorization).toBe('Bearer ' + key);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: '模型需求',
                description: '受控模型协议测试',
                acceptanceCriteria: [{ id: 'a', text: '可验证标准' }],
                suggestedTasks: [],
                openQuestions: [],
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  });
  const job = await user.call('post', base + '/proposals', {
    mode: 'model',
    rawText: '为当前平台增加可验证的需求搜索功能',
  });
  await vi.waitFor(async () => {
    expect((await user.call('get', base + '/proposals/' + job.body.data.id)).body.data.status).toBe(
      'succeeded',
    );
  });
  expect(fetchMock).toHaveBeenCalledOnce();
  await user.call('delete', '/model-connection');
  expect((await user.call('get', '/model-connection')).body.data.configured).toBe(false);
  const invalid = await user.call('put', '/model-connection', {
    provider: 'custom',
    model: 'x',
    apiKey: key,
  });
  expect(invalid.status).toBe(422);
  expect(JSON.stringify(invalid.body)).not.toContain(key);
});
async function projectReady() {
  const f = setup(),
    p = await f.client('product'),
    dev = await f.client('dev'),
    rev = await f.client('reviewer'),
    release = await f.client('release');
  const created = await p.call('post', '/workspaces/w/projects', { name: 'test project' });
  expect(created.status).toBe(201);
  const base = '/workspaces/w/projects/' + created.body.data.id;
  let tag = (await p.call('get', base)).headers.etag;
  expect((await p.call('patch', base + '/source-config', { rootPath: f.root }, tag)).status).toBe(200);
  tag = (await p.call('get', base)).headers.etag;
  expect((await p.call('patch', base + '/check-definitions', { checks: f.checks }, tag)).status).toBe(
    200,
  );
  const c = await p.call('post', base + '/changes', {
    title: 'change',
    description: 'actual work',
    ownerId: 'dev',
    risk: 'medium',
    acceptanceCriteria: [{ id: 'a', text: 'value is ok' }],
  });
  expect(c.status).toBe(201);
  const url = base + '/changes/' + c.body.data.id;
  async function etag() {
    return (await p.call('get', url)).headers.etag;
  }
  expect((await p.call('post', url + '/actions/confirm', {}, await etag())).status).toBe(200);
  expect((await dev.call('post', url + '/actions/start', {}, await etag())).status).toBe(200);
  return { f, p, dev, rev, release, base, url, etag };
}
it('reports project readiness and retains saved requirements when recreating the API', async () => {
  const { f, p, base, url } = await projectReady();
  const health = await p.call('get', base + '/health');
  expect(health.status).toBe(200);
  expect(health.body.data).toMatchObject({
    database: 'connected',
    ready: true,
    requirements: 1,
    checkNames: ['test'],
  });
  const { createApp } = await import('../apps/api/src/app.js');
  const restarted = createApp(f.db, f.cfg);
  try {
    const fresh = request.agent(restarted);
    const session = await fresh.get('/api/v1/auth/session');
    const logged = await fresh
      .post('/api/v1/auth/login')
      .set('X-CSRF-Token', session.body.data.csrfToken)
      .send({ account: 'product', password: f.password });
    expect(logged.status).toBe(200);
    const persisted = await fresh.get('/api/v1' + url);
    expect(persisted.status).toBe(200);
    expect(persisted.body.data.title).toBe('change');
  } finally {
    restarted.locals.dispose();
  }
  const invalid = await p.call('post', base + '/changes', {
    title: '空说明',
    description: '',
    ownerId: 'product',
    risk: 'low',
    acceptanceCriteria: [{ id: 'a', text: '标准' }],
  });
  expect(invalid.status).toBe(422);
  expect(invalid.body.error.message).toContain('需求说明');
  const outsider = await f.client('dev');
  expect((await outsider.call('get', '/workspaces/other/projects/x/health')).status).toBe(403);
});

it('tests model JSON connection with a fixed probe, protecting keys and isolating sessions', async () => {
  const f = setup();
  const p = await f.client('product');
  expect((await p.call('post', '/model-connection/test')).status).toBe(422);
  const key = 'probe-fixture-only';
  await p.call('put', '/model-connection', {
    provider: 'deepseek',
    model: 'deepseek-chat',
    apiKey: key,
  });
  const mock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), {
        status: 200,
      }),
    );
  const response = await p.call('post', '/model-connection/test');
  expect(response.status).toBe(200);
  expect(response.body.data.status).toBe('passed');
  expect(JSON.stringify(response.body)).not.toContain(key);
  expect(JSON.parse(String(mock.mock.calls[0]![1]!.body)).messages[1].content).toContain(
    'Connection probe',
  );
  const other = await f.client('dev');
  expect((await other.call('post', '/model-connection/test')).status).toBe(422);
  mock.mockResolvedValueOnce(new Response('', { status: 401 }));
  const denied = await p.call('post', '/model-connection/test');
  expect(denied.status).toBe(502);
  expect(denied.body.error.message).toContain('401');
  expect(JSON.stringify(f.db.prepare('SELECT * FROM idempotency').all())).not.toContain('probe-fixture');
});
async function readyForReview(ctx: Awaited<ReturnType<typeof projectReady>>, assigneeId = 'dev') {
  const { f, dev, url, etag } = ctx;
  expect(
    (
      await dev.call(
        'post',
        url + '/tasks',
        {
          title: 'implement',
          assigneeId,
          criterionIds: ['a'],
          completed: true,
          implementationNotes: 'Verified actual check',
        },
        await etag(),
      )
    ).status,
  ).toBe(201);
  expect(
    (
      await dev.call(
        'post',
        url + '/acceptance-evidence',
        { criterionId: 'a', name: 'test evidence', url: 'https://example.test/result' },
        await etag(),
      )
    ).status,
  ).toBe(201);
  const check = await dev.call('post', url + '/checks', { checkNames: ['test'] }, await etag());
  expect(check.status).toBe(202);
  await workOnce(f.db, f.cfg);
  const checked = await dev.call('get', url + '/checks/' + check.body.data.id);
  expect(checked.body.data.status).toBe('passed');
  return check.body.data.id;
}
describe('real HTTP and SQLite workflows', () => {
  it('health, invalid JSON and login CSRF are explicit', async () => {
    const f = setup();
    expect((await request(f.app).get('/api/v1/health')).body.data.status).toBe('ok');
    expect(
      (
        await request(f.app)
          .post('/api/v1/auth/login')
          .send({ account: 'product', password: f.password })
      ).status,
    ).toBe(403);
    expect((await request(f.app).post('/api/v1/auth/login').type('json').send('{broken')).status).toBe(
      400,
    );
  });
  it('enforces first-password restriction and revokes old sessions', async () => {
    const f = setup();
    f.db.prepare("UPDATE users SET must_change=1 WHERE id='dev'").run();
    const dev = await f.client('dev');
    expect((await dev.call('get', '/workspaces')).status).toBe(403);
    expect(
      (
        await dev.call('post', '/auth/change-password', {
          oldPassword: f.password,
          newPassword: 'short',
          confirmPassword: 'short',
        })
      ).status,
    ).toBe(422);
    const changed = await dev.call('post', '/auth/change-password', {
      oldPassword: f.password,
      newPassword: 'replacement-password-test',
      confirmPassword: 'replacement-password-test',
    });
    expect(changed.status).toBe(200);
    expect(changed.body.data.mustChangePassword).toBe(false);
  });
  it('isolates workspace/project resources and restricts membership', async () => {
    const { p, dev, base } = await projectReady();
    expect((await dev.call('get', '/workspaces/other/projects')).status).toBe(403);
    const etag = (await p.call('get', base)).headers.etag;
    expect(
      (
        await p.call(
          'patch',
          base,
          { name: 'private', description: '', restrictedAccess: true, members: ['product'] },
          etag,
        )
      ).status,
    ).toBe(200);
    expect((await dev.call('get', base)).status).toBe(404);
  });
  it('preserves concurrency, source versions and idempotent replay', async () => {
    const { p, dev, url, etag } = await projectReady();
    const old = await etag(),
      key = 'retry-one';
    const first = await dev.call(
      'post',
      url + '/tasks',
      { title: 'task', assigneeId: 'dev', criterionIds: ['a'] },
      old,
      key,
    );
    expect(first.status).toBe(201);
    expect(first.body.data.sourceVersion).toBe(2);
    const replay = await dev.call(
      'post',
      url + '/tasks',
      { title: 'task', assigneeId: 'dev', criterionIds: ['a'] },
      old,
      key,
    );
    expect(replay.status).toBe(201);
    expect(replay.body.data.tasks).toHaveLength(1);
    expect(
      (
        await dev.call(
          'post',
          url + '/tasks',
          { title: 'different', assigneeId: 'dev', criterionIds: ['a'] },
          old,
          key,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await p.call(
          'patch',
          url,
          {
            title: 'edited',
            description: 'x',
            businessOwner: '',
            ownerId: 'dev',
            risk: 'low',
            plannedDate: null,
            acceptanceCriteria: [{ id: 'a', text: 'value is ok' }],
          },
          old,
        )
      ).status,
    ).toBe(412);
  });
  it('executes checks, independent review, release snapshot and immutable exports', async () => {
    const ctx = await projectReady();
    await readyForReview(ctx);
    const { dev, rev, release, p, url, etag, f } = ctx;
    expect((await dev.call('post', url + '/actions/submit-review', {}, await etag())).status).toBe(200);
    expect(
      (
        await rev.call(
          'post',
          url + '/reviews',
          { decision: 'approve', opinion: 'independent review completed' },
          await etag(),
        )
      ).status,
    ).toBe(201);
    const old = await etag();
    const first = await release.call('post', url + '/releases', {}, old, 'release-retry');
    expect(first.status).toBe(201);
    expect((await release.call('post', url + '/releases', {}, old, 'release-retry')).body.data.id).toBe(
      first.body.data.id,
    );
    expect(
      (await dev.call('post', url + '/discussions', { body: 'post publish' }, await etag())).status,
    ).toBe(409);
    const exported = await p.call('get', url + '/releases/' + first.body.data.id + '/export');
    expect(exported.status).toBe(200);
    expect(exported.text).toContain('发布交接单');
    const audit = await p.call('post', '/workspaces/w/audit/verify', {});
    expect(audit.body.data.valid).toBe(true);
    f.db.prepare("UPDATE audit SET payload='[]' WHERE sequence=1").run();
    expect((await p.call('post', '/workspaces/w/audit/verify', {})).body.data.valid).toBe(false);
  });
  it('blocks publication after approval source drift and revokes approval on reopen', async () => {
    const ctx = await projectReady();
    await readyForReview(ctx);
    const { dev, rev, release, p, url, etag, f } = ctx;
    await dev.call('post', url + '/actions/submit-review', {}, await etag());
    expect(
      (
        await rev.call(
          'post',
          url + '/reviews',
          { decision: 'approve', opinion: 'independent' },
          await etag(),
        )
      ).status,
    ).toBe(201);
    writeFileSync(path.join(f.root, 'value.txt'), 'changed after approval');
    expect((await release.call('post', url + '/releases', {}, await etag())).status).toBe(409);
    writeFileSync(path.join(f.root, 'value.txt'), 'ok');
    expect(
      (await p.call('post', url + '/actions/reopen', { reason: 'recheck implementation' }, await etag()))
        .status,
    ).toBe(200);
    expect((f.db.prepare('SELECT revoked FROM reviews').get() as any).revoked).toBe(1);
    expect((await release.call('post', url + '/releases', {}, await etag())).status).toBe(409);
  });
  it('deduplicates active checks, cancels queued jobs, and expires abandoned worker leases', async () => {
    const ctx = await projectReady();
    const { dev, url, etag, f } = ctx;
    const a = await dev.call('post', url + '/checks', { checkNames: ['test'] }, await etag());
    expect(a.status).toBe(202);
    expect(
      (await dev.call('post', url + '/checks', { checkNames: ['test'] }, await etag())).status,
    ).toBe(409);
    expect(
      (await dev.call('post', url + '/checks/' + a.body.data.id + '/cancel', {}, await etag())).status,
    ).toBe(202);
    expect((await dev.call('get', url + '/checks/' + a.body.data.id)).body.data.status).toBe(
      'cancelled',
    );
    const b = await dev.call('post', url + '/checks', { checkNames: ['test'] }, await etag());
    f.db
      .prepare("UPDATE checks SET status='running',worker_id='abandoned',heartbeat=? WHERE id=?")
      .run(Date.now() - 60000, b.body.data.id);
    await workOnce(f.db, f.cfg);
    const row = f.db
      .prepare('SELECT status,worker_id FROM checks WHERE id=?')
      .get(b.body.data.id) as any;
    expect(row.status).toBe('interrupted');
    expect(row.worker_id).toBeNull();
  });
  it('paginates 1000 changes under ten concurrent sessions', async () => {
    const { f, p, dev, rev, release, base } = await projectReady();
    const projectId = base.split('/').at(-1);
    const document = JSON.stringify({
      title: 'paged demand',
      risk: 'low',
      ownerId: 'dev',
      acceptanceCriteria: [],
      tasks: [],
      evidence: [],
      participants: [],
      discussions: [],
    });
    f.db.transaction(() => {
      for (let i = 0; i < 1000; i++)
        f.db
          .prepare('INSERT INTO changes(id,project_id,document,created_at) VALUES(?,?,?,?)')
          .run('perf-' + i, projectId, document, new Date().toISOString());
    })();
    const clients = [
      p,
      dev,
      rev,
      release,
      ...(await Promise.all(Array.from({ length: 6 }, () => f.client('product')))),
    ];
    const samples: number[] = [];
    for (let batch = 0; batch < 10; batch++)
      await Promise.all(
        clients.map(async (c) => {
          const start = performance.now();
          const r = await c.call('get', base + '/changes?page=2&pageSize=20');
          samples.push(performance.now() - start);
          expect(r.status).toBe(200);
          expect(r.body.data.items).toHaveLength(20);
          expect(r.body.data.total).toBe(1001);
        }),
      );
    samples.sort((a, b) => a - b);
    const p95 = samples[94];
    expect(p95).toBeLessThan(1000);
    mkdirSync('.tmp', { recursive: true });
    writeFileSync(
      '.tmp/performance.json',
      JSON.stringify(
        {
          endpoint: 'GET changes',
          rows: 1001,
          sessions: 10,
          samples: 100,
          p95Ms: p95,
          maxMs: samples.at(-1),
        },
        null,
        2,
      ),
    );
  });
  it('reads run artifacts by digest and refuses tampered evidence', async () => {
    const { f, p, base } = await projectReady();
    const id = 'run_integrity';
    const dir = path.join(f.root, '.zy', 'runs', id);
    mkdirSync(dir, { recursive: true });
    const bytes = JSON.stringify({ schemaVersion: 1, title: 'evidence' });
    writeFileSync(path.join(dir, 'task.json'), bytes);
    const { hash } = await import('@zy/core');
    writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ schemaVersion: 1, runId: id, artifacts: { 'task.json': hash(bytes) } }),
    );
    expect((await p.call('get', base + '/runs/' + id + '/artifacts/task')).status).toBe(200);
    writeFileSync(path.join(dir, 'task.json'), '{}');
    expect((await p.call('get', base + '/runs/' + id + '/artifacts/task')).status).toBe(409);
  });
  it('blocks implementer self-review even with reviewer role', async () => {
    const ctx = await projectReady();
    await readyForReview(ctx, 'reviewer');
    const { dev, rev, url, etag } = ctx;
    expect((await dev.call('post', url + '/actions/submit-review', {}, await etag())).status).toBe(200);
    expect(
      (await rev.call('post', url + '/reviews', { decision: 'approve', opinion: 'self' }, await etag()))
        .status,
    ).toBe(403);
  });
  it('rejects stale checks after uncommitted source changes', async () => {
    const ctx = await projectReady();
    await readyForReview(ctx);
    writeFileSync(path.join(ctx.f.root, 'value.txt'), 'changed');
    const gates = await ctx.dev.call('get', ctx.url + '/gates');
    expect(gates.body.data.allowedActions.submitReview).toBe(false);
    expect(
      (await ctx.dev.call('post', ctx.url + '/actions/submit-review', {}, await ctx.etag())).status,
    ).toBe(409);
  });
  it('requires complete criteria references and safe HTTP links', async () => {
    const { dev, url, etag } = await projectReady();
    expect(
      (
        await dev.call(
          'post',
          url + '/tasks',
          { title: 'bad', assigneeId: 'dev', criterionIds: ['missing'] },
          await etag(),
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await dev.call(
          'post',
          url + '/acceptance-evidence',
          { criterionId: 'a', name: 'bad', url: 'javascript:alert(1)' },
          await etag(),
        )
      ).status,
    ).toBe(422);
  });
  it('rule jobs need no model, preserve contract and reject oversize suggestions', async () => {
    const { p, base } = await projectReady();
    const r = await p.call('post', base + '/proposals', {
      rawText: '为工单增加标题搜索并支持筛选结果',
      mode: 'rule',
    });
    expect(r.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const job = (await p.call('get', base + '/proposals/' + r.body.data.id)).body.data;
    expect(job.status).toBe('succeeded');
    const task = {
      schemaVersion: 1,
      taskId: 'T-1',
      ...job.result,
      allowedFiles: ['value.txt'],
      contextFiles: [],
      checks: ['test'],
    };
    expect(taskSchema.safeParse(task).success).toBe(true);
    expect((await p.call('post', base + '/task-exports', task)).status).toBe(200);
    expect(taskSchema.safeParse({ ...task, allowedFiles: ['../outside'] }).success).toBe(false);
    expect(
      taskSchema.safeParse({ ...task, suggestedTasks: Array(9).fill(job.result.suggestedTasks[0]) })
        .success,
    ).toBe(false);
    expect(
      (
        await p.call('post', base + '/proposals', {
          rawText: '为工单增加标题搜索并支持筛选结果',
          mode: 'model',
        })
      ).status,
    ).toBe(503);
  });
});
