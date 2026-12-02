import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { openDb } from '../apps/api/src/db.js';
import { createApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';
it('built backup/restore validates copies, rejects overwrite and corrupted checksum', async () => {
  const f = fixture();
  try {
    const owner = await f.client('product');
    const project = await owner.call('post', '/workspaces/w/projects', {
      name: 'Restored business project',
    });
    await owner.call('post', '/workspaces/w/projects/' + project.body.data.id + '/changes', {
      title: 'Restored demand',
      description: 'persisted',
      ownerId: 'dev',
      risk: 'low',
      acceptanceCriteria: [{ id: 'a', text: 'preserve' }],
    });
    const backup = path.join(f.dir, 'backup.sqlite'),
      restored = path.join(f.dir, 'restored.sqlite'),
      env = { ...process.env, DB_PATH: f.cfg.DB_PATH };
    execFileSync(process.execPath, ['scripts/backup.mjs', backup], { env, stdio: 'pipe' });
    execFileSync(process.execPath, ['scripts/restore.mjs', '--from', backup, '--to', restored], {
      env,
      stdio: 'pipe',
    });
    const db = openDb(restored);
    expect(db.prepare('SELECT count(*) AS n FROM users').get()).toEqual({ n: 4 });
    const app = createApp(db, { ...f.cfg, DB_PATH: restored });
    try {
      const agent = request.agent(app);
      const session = await agent.get('/api/v1/auth/session');
      const login = await agent
        .post('/api/v1/auth/login')
        .set('X-CSRF-Token', session.body.data.csrfToken)
        .send({ account: 'product', password: f.password });
      expect(login.status).toBe(200);
      const changes = await agent.get(
        '/api/v1/workspaces/w/projects/' + project.body.data.id + '/changes',
      );
      expect(changes.body.data.items[0].title).toBe('Restored demand');
    } finally {
      app.locals.dispose();
      db.close();
    }
    expect(() =>
      execFileSync(process.execPath, ['scripts/restore.mjs', '--from', backup, '--to', restored], {
        env,
        stdio: 'pipe',
      }),
    ).toThrow();
    const manifest = JSON.parse(readFileSync(backup + '.json', 'utf8'));
    manifest.sha256 = 'corrupted';
    writeFileSync(backup + '.json', JSON.stringify(manifest));
    expect(() =>
      execFileSync(
        process.execPath,
        ['scripts/restore.mjs', '--from', backup, '--to', path.join(f.dir, 'bad.sqlite')],
        { env, stdio: 'pipe' },
      ),
    ).toThrow();
  } finally {
    f.dispose();
  }
});
