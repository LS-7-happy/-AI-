import Database from 'better-sqlite3';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { hash, now, uid } from '@zy/core';
export function openDb(filename: string) {
  mkdirSync(path.dirname(filename), { recursive: true });
  const db = new Database(filename);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  return db;
}
export type Db = ReturnType<typeof openDb>;
export function migrate(db: Db, directory = path.resolve('migrations')) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)',
  );
  for (const name of readdirSync(directory)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    const sql = readFileSync(path.join(directory, name), 'utf8');
    const checksum = hash(sql);
    const existing = db
      .prepare('SELECT checksum FROM schema_migrations WHERE version=?')
      .get(name) as any;
    if (existing && existing.checksum !== checksum) throw new Error(`迁移已被修改: ${name}`);
    if (!existing)
      db.transaction(() => {
        db.exec(sql);
        db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(name, checksum, now());
      })();
  }
}
export function audit(
  db: Db,
  workspaceId: string,
  actorId: string | null,
  action: string,
  payload: unknown,
  projectId: string | null = null,
  changeId: string | null = null,
) {
  const previous = db
    .prepare('SELECT sequence,event_hash FROM audit WHERE workspace_id=? ORDER BY sequence DESC LIMIT 1')
    .get(workspaceId) as any;
  const event = {
    id: uid('evt'),
    workspaceId,
    sequence: (previous?.sequence || 0) + 1,
    actorId,
    projectId,
    changeId,
    action,
    payload,
    createdAt: now(),
    previousHash: previous?.event_hash || '0'.repeat(64),
  };
  db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
    event.id,
    workspaceId,
    event.sequence,
    actorId,
    projectId,
    changeId,
    action,
    JSON.stringify(payload),
    event.createdAt,
    event.previousHash,
    hash(event),
  );
  return event;
}

export function assertSchema(db: Db, directory = path.resolve('migrations')) {
  const expected = readdirSync(directory)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const actual = db.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all() as {
    version: string;
    checksum: string;
  }[];
  if (
    actual.length !== expected.length ||
    actual.some(
      (row, i) =>
        row.version !== expected[i] ||
        row.checksum !== hash(readFileSync(path.join(directory, expected[i]), 'utf8')),
    )
  ) {
    throw new Error('Database schema differs from current migrations; migrate before startup');
  }
}
