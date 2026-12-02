import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { config } from '../apps/api/src/config.js';
import { openDb, migrate } from '../apps/api/src/db.js';
import { createApp } from '../apps/api/src/app.js';
import { passwordHash } from '../apps/api/src/security.js';
import { uid } from '@zy/core';
export function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zy-integration-')),
    root = path.join(dir, 'project');
  mkdirSync(path.join(root, '.zy'), { recursive: true });
  writeFileSync(path.join(root, 'value.txt'), 'ok');
  writeFileSync(
    path.join(root, 'check.mjs'),
    "import { readFileSync } from 'node:fs'; if(readFileSync('value.txt','utf8')!=='ok')process.exit(1); console.log('actual check passed');",
  );
  const checks = { test: { command: 'node', args: ['check.mjs'], timeoutMs: 1000 } };
  writeFileSync(path.join(root, '.zy', 'project.json'), JSON.stringify({ schemaVersion: 1, checks }));
  const cfg = config({
    ...process.env,
    NODE_ENV: 'test',
    DB_PATH: path.join(dir, 'test.sqlite'),
    ALLOWED_PROJECT_ROOTS: dir,
    PUBLIC_ORIGIN: 'http://localhost:5173',
  });
  const db = openDb(cfg.DB_PATH);
  migrate(db);
  db.prepare('INSERT INTO workspaces VALUES(?,?)').run('w', 'test workspace');
  db.prepare('INSERT INTO workspaces VALUES(?,?)').run('other', 'other workspace');
  const password = 'temporary-test-only-' + uid();
  for (const [id, role] of [
    ['product', 'product_owner'],
    ['dev', 'developer'],
    ['reviewer', 'reviewer'],
    ['release', 'release_manager'],
  ]) {
    db.prepare('INSERT INTO users(id,account,name,password,must_change,admin) VALUES(?,?,?,?,0,?)').run(
      id,
      id,
      id,
      passwordHash(password),
      id === 'product' ? 1 : 0,
    );
    db.prepare('INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,?)').run('w', id, role);
  }
  const app = createApp(db, cfg);
  async function client(account: string) {
    const agent = request.agent(app);
    let csrf = (await agent.get('/api/v1/auth/session')).body.data.csrfToken;
    const logged = await agent
      .post('/api/v1/auth/login')
      .set('X-CSRF-Token', csrf)
      .send({ account, password });
    if (logged.status !== 200) throw new Error(JSON.stringify(logged.body));
    csrf = logged.body.data.csrfToken;
    return {
      agent,
      csrf,
      async call(method: string, url: string, body?: any, etag?: string, key = uid()) {
        const http: any = agent;
        let req = http[method]('/api/v1' + url)
          .set('X-CSRF-Token', csrf)
          .set('Idempotency-Key', key);
        if (etag) req = req.set('If-Match', etag);
        return body === undefined ? req : req.send(body);
      },
    };
  }
  return {
    db,
    cfg,
    app,
    root,
    checks,
    dir,
    password,
    client,
    dispose() {
      app.locals.dispose();
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}
