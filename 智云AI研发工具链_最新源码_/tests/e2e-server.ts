import { mkdirSync, writeFileSync } from 'node:fs';
import { fixture } from './helpers.js';
import { workOnce } from '../apps/worker/src/index.js';
const f = fixture();
const p = await f.client('product');
const project = (await p.call('post', '/workspaces/w/projects', { name: '端到端验收工程' })).body.data;
const base = '/workspaces/w/projects/' + project.id;
let etag = (await p.call('get', base)).headers.etag;
await p.call('patch', base + '/source-config', { rootPath: f.root }, etag);
etag = (await p.call('get', base)).headers.etag;
await p.call('patch', base + '/check-definitions', { checks: f.checks }, etag);
mkdirSync('.tmp', { recursive: true });
writeFileSync(
  '.tmp/e2e-info.json',
  JSON.stringify({ password: f.password, projectId: project.id, workspaceId: 'w' }),
  { mode: 0o600 },
);
const server = f.app.listen(3000, '127.0.0.1');
let busy = false;
const timer = setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await workOnce(f.db, f.cfg);
  } finally {
    busy = false;
  }
}, 200);
async function stop() {
  clearInterval(timer);
  server.close();
  while (busy) await new Promise((r) => setTimeout(r, 100));
  f.dispose();
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
