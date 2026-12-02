import { config } from './config.js';
import { openDb, assertSchema } from './db.js';
import { createApp } from './app.js';
import { mkdirSync } from 'node:fs';
const cfg = config();
cfg.allowedRoots.forEach((root) => mkdirSync(root, { recursive: true }));
const db = openDb(cfg.DB_PATH);
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get())
  throw new Error('数据库未迁移，请先npm run db:migrate');
assertSchema(db);
const app = createApp(db, cfg);
const server = app.listen(cfg.PORT, '127.0.0.1', () =>
  console.info(`API listening http://127.0.0.1:${cfg.PORT}`),
);
function shutdown() {
  app.locals.dispose();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
