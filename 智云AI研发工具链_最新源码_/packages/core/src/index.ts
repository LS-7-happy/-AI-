import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, lstatSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { AppError, relativeFileSchema, projectConfigSchema, type ProjectConfig } from '@zy/contracts';
export const uid = (prefix = 'id') => `${prefix}_${randomUUID()}`;
export const now = () => new Date().toISOString();
export function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
export const hash = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : canonical(value))
    .digest('hex');
export function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}
export function safeFile(rootInput: string, relative: string) {
  relativeFileSchema.parse(relative);
  const root = realpathSync(rootInput);
  const target = path.resolve(root, relative);
  if (!inside(root, target)) throw new AppError(422, 'PATH_OUTSIDE_ROOT', '路径越出项目范围');
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if (lstatSync(current).isSymbolicLink())
      throw new AppError(422, 'PATH_OUTSIDE_ROOT', '不支持符号链接或junction');
    if (!inside(root, realpathSync(current)))
      throw new AppError(422, 'PATH_OUTSIDE_ROOT', '真实路径越界');
  }
  if (!lstatSync(target).isFile()) throw new AppError(422, 'VALIDATION_FAILED', '仅支持已有普通文件');
  return target;
}
export function readText(root: string, relative: string, maxBytes = 262144) {
  const buffer = readFileSync(safeFile(root, relative));
  if (buffer.length > maxBytes || buffer.includes(0))
    throw new AppError(422, 'VALIDATION_FAILED', '文件过大或属于二进制文件');
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
}
export function fingerprint(rootInput: string) {
  const root = realpathSync(rootInput);
  const entries: [string, string][] = [];
  const ignored = new Set([
    'node_modules',
    '.git',
    'dist',
    'coverage',
    'test-results',
    'playwright-report',
    '.npm-cache',
  ]);
  function walk(dir: string, relative = '') {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, 'en'),
    )) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (
        ignored.has(entry.name) ||
        rel === '.zy/runs' ||
        rel === '.zy/lock' ||
        entry.name === '.env' ||
        /\.(log|sqlite(?:-wal|-shm)?)$/.test(entry.name)
      )
        continue;
      if (entry.isSymbolicLink())
        throw new AppError(422, 'PATH_OUTSIDE_ROOT', `指纹范围包含链接: ${rel}`);
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) {
        if (entries.length >= 20000) throw new AppError(422, 'VALIDATION_FAILED', '项目文件数量超限');
        entries.push([rel, hash(readFileSync(path.join(dir, entry.name)))]);
      }
    }
  }
  walk(root);
  return hash(entries);
}
export function loadProject(root: string): ProjectConfig {
  return projectConfigSchema.parse(JSON.parse(readFileSync(safeFile(root, '.zy/project.json'), 'utf8')));
}
export function authorizedRoot(input: string, allowed: string[]) {
  if (!existsSync(input)) throw new AppError(422, 'VALIDATION_FAILED', '源目录不存在');
  const actual = realpathSync(input);
  if (
    !lstatSync(actual).isDirectory() ||
    !allowed.some((r) => existsSync(r) && inside(realpathSync(r), actual))
  )
    throw new AppError(403, 'PATH_OUTSIDE_ROOT', '目录不属于管理员授权根范围');
  return actual;
}
