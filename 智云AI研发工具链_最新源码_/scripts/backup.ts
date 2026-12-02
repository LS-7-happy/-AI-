import { existsSync, writeFileSync, readFileSync, mkdirSync, unlinkSync, linkSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { hash, now } from '@zy/core';
if (!process.env.DB_PATH || !existsSync(process.env.DB_PATH))
  throw new Error('DB_PATH必须指向已存在的源数据库');
const target = process.argv[2];
if (!target) throw new Error('请指定全新的备份路径');
if (existsSync(target) || existsSync(target + '.json'))
  throw new Error('目标或校验清单已存在，拒绝覆盖');
mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
const temporary = target + '.' + process.pid + '.partial';
let published = false;
const db = new Database(process.env.DB_PATH, { readonly: true, fileMustExist: true });
try {
  writeFileSync(temporary, '', { flag: 'wx' });
  await db.backup(temporary);
  const copy = new Database(temporary, { readonly: true, fileMustExist: true });
  try {
    if (
      copy.pragma('integrity_check', { simple: true }) !== 'ok' ||
      (copy.pragma('foreign_key_check') as unknown[]).length
    )
      throw new Error('备份数据库完整性失败');
    linkSync(temporary, target);
    published = true;
    writeFileSync(
      target + '.json',
      JSON.stringify(
        {
          schemaVersion: 1,
          sha256: hash(readFileSync(target)),
          migrations: copy
            .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
            .all(),
          createdAt: now(),
        },
        null,
        2,
      ),
      { flag: 'wx' },
    );
  } finally {
    copy.close();
  }
  console.info('备份及校验清单已创建');
} catch (e) {
  if (published && existsSync(target)) unlinkSync(target);
  throw e;
} finally {
  if (existsSync(temporary)) unlinkSync(temporary);
  db.close();
}
