import { config } from '../../api/src/config.js';
import { openDb, assertSchema } from '../../api/src/db.js';
import { uid, now, authorizedRoot, hash, fingerprint } from '@zy/core';
import { lockProject, verifyInSnapshot } from '../../../packages/core/src/execution.js';
import { checkDefinitionSchema } from '@zy/contracts';
import { z } from 'zod';
import { pathToFileURL } from 'node:url';
export async function workOnce(
  db: ReturnType<typeof openDb>,
  cfg: ReturnType<typeof config>,
  workerId = uid('worker'),
) {
  db.prepare(
    "UPDATE checks SET status='interrupted',worker_id=NULL,finished_at=? WHERE status IN ('running','cancelling') AND heartbeat<?",
  ).run(now(), Date.now() - 30000);
  const job = db.transaction(() => {
    const row = db
      .prepare("SELECT * FROM checks WHERE status='queued' ORDER BY created_at LIMIT 1")
      .get() as any;
    if (!row) return null;
    db.prepare(
      "UPDATE checks SET status='running',worker_id=?,heartbeat=?,started_at=? WHERE id=? AND status='queued'",
    ).run(workerId, Date.now(), now(), row.id);
    return row;
  })();
  if (!job) return false;
  const controller = new AbortController();
  let release: (() => void) | undefined;
  let logs: any[] = [],
    truncated = false;
  const interval = setInterval(() => {
    const row = db.prepare('SELECT status,worker_id FROM checks WHERE id=?').get(job.id) as any;
    if (row?.worker_id !== workerId || !['running', 'cancelling'].includes(row?.status))
      controller.abort();
    if (row?.status === 'cancelling') controller.abort();
    db.prepare('UPDATE checks SET heartbeat=? WHERE id=? AND worker_id=?').run(
      Date.now(),
      job.id,
      workerId,
    );
  }, 100);
  try {
    const project = db.prepare('SELECT * FROM projects WHERE id=?').get(job.project_id) as any;
    const root = authorizedRoot(project.source, cfg.allowedRoots);
    release = lockProject(root);
    if (hash(JSON.parse(project.checks)) !== job.config_hash || fingerprint(root) !== job.fingerprint)
      throw new Error('源码或检查定义已变化，请重新执行');
    const defs = z.record(z.string(), checkDefinitionSchema).parse(JSON.parse(job.definitions));
    const outcome = await verifyInSnapshot(root, defs, {
      signal: controller.signal,
      maxBytes: cfg.CHECK_MAX_LOG_BYTES,
      onLog: (stream, text) => {
        logs.push({ sequence: logs.length, stream, text, timestamp: now() });
        if (Buffer.byteLength(JSON.stringify(logs)) > cfg.CHECK_MAX_LOG_BYTES) {
          logs = logs.slice(0, -1);
          truncated = true;
        }
        db.prepare('UPDATE checks SET logs=?,truncated=? WHERE id=? AND worker_id=?').run(
          JSON.stringify(logs),
          +truncated,
          job.id,
          workerId,
        );
      },
    });
    const change = db.prepare('SELECT source_version FROM changes WHERE id=?').get(job.change_id) as any;
    const latest = db.prepare('SELECT * FROM projects WHERE id=?').get(job.project_id) as any;
    const stale =
      outcome.stale ||
      change.source_version !== job.source_version ||
      latest.source !== project.source ||
      hash(JSON.parse(latest.checks)) !== job.config_hash;
    const current = db.prepare('SELECT status,worker_id FROM checks WHERE id=?').get(job.id) as any;
    const status =
      outcome.status === 'interrupted'
        ? 'interrupted'
        : current.status === 'cancelling'
          ? 'cancelled'
          : outcome.status;
    db.prepare(
      'UPDATE checks SET status=?,stale=?,results=?,truncated=?,finished_at=? WHERE id=? AND worker_id=?',
    ).run(
      status,
      +stale,
      JSON.stringify(outcome.results),
      +(truncated || outcome.results.some((v) => v.truncated)),
      now(),
      job.id,
      workerId,
    );
  } catch (e: any) {
    logs.push({ sequence: logs.length, stream: 'stderr', text: e.message, timestamp: now() });
    db.prepare('UPDATE checks SET status=?,stale=1,logs=?,finished_at=? WHERE id=? AND worker_id=?').run(
      controller.signal.aborted ? 'cancelled' : 'failed',
      JSON.stringify(logs),
      now(),
      job.id,
      workerId,
    );
  } finally {
    clearInterval(interval);
    release?.();
  }
  return true;
}
// Tests import workOnce without starting a background loop.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = config(),
    db = openDb(cfg.DB_PATH),
    workerId = uid('worker');
  assertSchema(db);
  let stopping = false;
  const stop = () => {
    stopping = true;
    db.prepare("UPDATE checks SET status='cancelling' WHERE worker_id=? AND status='running'").run(
      workerId,
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.info('Worker ready');
  (async () => {
    while (!stopping) {
      if (!(await workOnce(db, cfg, workerId))) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    db.close();
  })().catch((e) => {
    console.error(e.message);
    db.close();
    process.exitCode = 1;
  });
}
