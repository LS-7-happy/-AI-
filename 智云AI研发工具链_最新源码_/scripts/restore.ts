import { readFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs';
import Database from 'better-sqlite3';
import { canonical, hash } from '@zy/core';
const args = process.argv.slice(2),
  source = args[args.indexOf('--from') + 1],
  target = args[args.indexOf('--to') + 1];
if (!args.includes('--from') || !args.includes('--to') || !source || !target)
  throw new Error('用法 --from 备份 --to 新文件');
if (existsSync(target)) throw new Error('恢复目标已存在，拒绝覆盖');
const bytes = readFileSync(source),
  manifest = JSON.parse(readFileSync(source + '.json', 'utf8'));
if (manifest.schemaVersion !== 1 || manifest.sha256 !== hash(bytes))
  throw new Error('备份清单或SHA-256不匹配');
const db = new Database(source, { readonly: true, fileMustExist: true });
try {
  if (
    db.pragma('integrity_check', { simple: true }) !== 'ok' ||
    (db.pragma('foreign_key_check') as unknown[]).length
  )
    throw new Error('数据库完整性或外键失败');
  if (
    canonical(db.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all()) !==
    canonical(manifest.migrations)
  )
    throw new Error('数据库迁移版本与清单不一致');
  for (const row of manifest.migrations) {
    if (typeof row.version !== 'string' || !/^\d+_[a-zA-Z0-9_-]+\.sql$/.test(row.version))
      throw new Error('Invalid migration filename');
    const current = readFileSync('migrations/' + row.version);
    if (hash(current) !== row.checksum) throw new Error('当前程序不支持该备份的数据库版本');
  }
  writeFileSync(target, bytes, { flag: 'wx' });
  const restored = new Database(target, { readonly: true });
  try {
    if (restored.pragma('integrity_check', { simple: true }) !== 'ok')
      throw new Error('恢复副本验证失败');
  } catch (e) {
    restored.close();
    unlinkSync(target);
    throw e;
  }
  restored.close();
  console.info('恢复副本已验证，未切换生产数据库');
} finally {
  db.close();
}
