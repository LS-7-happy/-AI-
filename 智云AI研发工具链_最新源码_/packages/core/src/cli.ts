import 'dotenv/config';
import { Command } from 'commander';
import { z } from 'zod';
import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  existsSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { AppError, taskSchema, projectConfigSchema, type TaskContract } from '@zy/contracts';
import { hash, now, uid, loadProject, readText, safeFile, fingerprint } from './index.js';
import { ensureZy, lockProject, verifyInSnapshot } from './execution.js';
import { modelJson } from './model.js';

const parseFile = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
function write(file: string, data: any) {
  const temp = file + '.tmp';
  writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(temp, file);
}
function directory(root: string, id?: string) {
  ensureZy(root);
  const runs = path.join(root, '.zy', 'runs');
  if (existsSync(runs) && lstatSync(runs).isSymbolicLink()) throw new Error('证据目录不能是链接');
  mkdirSync(runs, { recursive: true });
  if (!id) return runs;
  if (!/^run_[\w-]+$/.test(id)) throw new Error('运行编号无效');
  const target = path.join(runs, id);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error('运行目录不能是链接');
  return target;
}
function artifact(root: string, id: string, name: string) {
  return parseFile(safeFile(root, `.zy/runs/${id}/${name}`));
}
function save(root: string, id: string, name: string, data: any) {
  write(path.join(directory(root, id), name), data);
}
function manifest(root: string, id: string) {
  const m = artifact(root, id, 'manifest.json');
  if (m.schemaVersion !== 1 || m.runId !== id) throw new Error('不支持的运行格式');
  for (const [name, digest] of Object.entries(m.artifacts || {})) {
    if (hash(readFileSync(safeFile(root, `.zy/runs/${id}/${name}`))) !== digest)
      throw new Error('运行证据已被修改: ' + name);
  }
  return m;
}
function update(root: string, id: string, changes: any) {
  const m = artifact(root, id, 'manifest.json'),
    artifacts: Record<string, string> = {};
  for (const name of [
    'task.json',
    'candidate.json',
    'review.json',
    'model-review.json',
    'apply.json',
    'verification.json',
    'rollback.json',
    'handoff.json',
  ])
    if (existsSync(path.join(directory(root, id), name)))
      artifacts[name] = hash(readFileSync(safeFile(root, `.zy/runs/${id}/${name}`)));
  save(root, id, 'manifest.json', { ...m, ...changes, artifacts, updatedAt: now() });
}
function inputs(root: string, task: TaskContract) {
  const cfg = loadProject(root);
  const paths = [...task.allowedFiles, ...task.contextFiles];
  if (paths.length > cfg.contextLimits.maxFiles) throw new Error('上下文文件数量超限');
  let bytes = 0;
  const files: Record<string, string> = {};
  for (const file of paths) {
    const content = readText(root, file, cfg.contextLimits.maxFileBytes);
    bytes += Buffer.byteLength(content);
    if (bytes > cfg.contextLimits.maxTotalBytes) throw new Error('总上下文大小超限');
    files[file] = content;
  }
  for (const check of task.checks)
    if (!cfg.checks[check]) throw new Error('检查未在项目配置中允许: ' + check);
  return { files, cfg };
}
function assertFresh(root: string, run: any, candidate: any) {
  const task = taskSchema.parse(artifact(root, run.runId, 'task.json'));
  if (hash(inputs(root, task).files) !== candidate.contextHash)
    throw new Error('上下文或目标源码已变化，请重新生成并审查候选');
  if (
    hash(candidate.baseline) !== candidate.baselineHash ||
    hash(candidate.files) !== candidate.candidateHash
  )
    throw new Error('候选或基线摘要不匹配');
  return task;
}
const modelOptions = () => ({
  baseUrl: process.env.MODEL_BASE_URL || '',
  name: process.env.MODEL_NAME || '',
  apiKey: process.env.MODEL_API_KEY || '',
  timeoutMs: Number(process.env.MODEL_TIMEOUT_MS || 60000),
});
async function draft(root: string, task: TaskContract, parent?: any) {
  const { files } = inputs(root, task);
  const id = uid('run'),
    dir = directory(root, id);
  mkdirSync(dir, { recursive: false });
  save(root, id, 'task.json', task);
  save(root, id, 'manifest.json', {
    schemaVersion: 1,
    runId: id,
    taskId: task.taskId,
    parentRunId: parent?.runId || null,
    repairDepth: parent ? parent.repairDepth + 1 : 0,
    status: 'generating',
    createdAt: now(),
    artifacts: {},
  });
  try {
    const repairEvidence = parent ? artifact(root, parent.runId, 'verification.json') : null;
    const result = await modelJson(
      modelOptions(),
      `请仅修改允许的已有普通文本文件，返回JSON {files:{相对路径:完整新文件内容}}，不可执行命令。任务：${JSON.stringify(task)}\n授权上下文：${JSON.stringify(files)}\n失败证据：${JSON.stringify(repairEvidence)}`,
    );
    const parsed = z
      .object({ files: z.record(z.string(), z.string().max(1048576)) })
      .strict()
      .parse(result);
    if (
      !Object.keys(parsed.files).length ||
      Object.keys(parsed.files).some((f) => !task.allowedFiles.includes(f))
    )
      throw new Error('模型候选包含未授权路径或为空');
    const baseline = Object.fromEntries(task.allowedFiles.map((f) => [f, files[f]]));
    const candidate = {
      schemaVersion: 1,
      files: parsed.files,
      baseline,
      baselineHash: hash(baseline),
      candidateHash: hash(parsed.files),
      contextHash: hash(files),
    };
    save(root, id, 'candidate.json', candidate);
    update(root, id, {
      status: 'candidate',
      candidateHash: candidate.candidateHash,
      baselineHash: candidate.baselineHash,
      contextHash: candidate.contextHash,
    });
    return { runId: id, status: 'candidate' };
  } catch (e) {
    update(root, id, { status: 'generation_failed' });
    throw e;
  }
}
function replaceFiles(root: string, files: Record<string, string>) {
  const before: Record<string, string> = {};
  const changed: string[] = [];
  try {
    for (const [file, content] of Object.entries(files)) {
      const actual = safeFile(root, file);
      before[file] = readText(root, file);
      const temp = actual + '.zy-tmp-' + uid();
      writeFileSync(temp, content, { flag: 'wx', mode: lstatSync(actual).mode });
      safeFile(root, file);
      renameSync(temp, actual);
      changed.push(file);
    }
  } catch (e) {
    for (const file of changed) {
      const actual = safeFile(root, file);
      writeFileSync(actual, before[file]);
    }
    throw e;
  }
}
export async function main(argv = process.argv) {
  const program = new Command()
    .name('zy')
    .description('智云AI本地研发工具链')
    .version('2.1.0')
    .option('--project-root <path>', '授权项目绝对路径', process.cwd());
  const root = (cmd: any) => {
    const value = cmd.optsWithGlobals().projectRoot;
    if (!path.isAbsolute(value)) throw new Error('--project-root必须为绝对路径');
    return realpathSync(value);
  };
  const output = (v: any) => console.info(JSON.stringify(v, null, 2));
  program.command('init').action((_opts, cmd) => {
    const r = root(cmd),
      zy = ensureZy(r),
      file = path.join(zy, 'project.json');
    if (existsSync(file)) throw new Error('已有配置，拒绝覆盖，请维护.zy/project.json');
    const cfg = projectConfigSchema.parse({ schemaVersion: 1, checks: {} });
    write(file, cfg);
    mkdirSync(path.join(zy, 'rules'), { recursive: true });
    writeFileSync(path.join(zy, 'rules', 'README.md'), '只读取授权上下文；人工明确采用后才写源码。\n', {
      flag: 'wx',
    });
    output({ initialized: true, next: '请维护项目checks配置，再doctor' });
  });
  program.command('doctor').action((_opts, cmd) => {
    const r = root(cmd),
      cfg = loadProject(r);
    output({
      node: process.versions.node,
      nodeSupported: Number(process.versions.node.split('.')[0]) >= 24,
      project: r,
      checks: Object.keys(cfg.checks),
      modelConfigured: !!(modelOptions().apiKey && modelOptions().baseUrl && modelOptions().name),
      packageManifest: existsSync(path.join(r, 'package.json')),
      dependenciesInstalled: existsSync(path.join(r, 'node_modules')),
    });
  });
  for (const name of ['context', 'plan'])
    program
      .command(name)
      .argument('<task>')
      .action((file, _opts, cmd) => {
        const r = root(cmd),
          task = taskSchema.parse(parseFile(file)),
          { files } = inputs(r, task);
        output({
          taskId: task.taskId,
          allowedFiles: task.allowedFiles,
          contextFiles: task.contextFiles,
          files: Object.entries(files).map(([path, content]) => ({
            path,
            sha256: hash(content),
            bytes: Buffer.byteLength(content),
          })),
          contextHash: hash(files),
          checks: task.checks,
          modelCalled: false,
        });
      });
  program
    .command('draft')
    .argument('<task>')
    .action(async (file, _opts, cmd) => {
      const r = root(cmd),
        release = lockProject(r);
      try {
        output(await draft(r, taskSchema.parse(parseFile(file))));
      } finally {
        release();
      }
    });
  program
    .command('diff')
    .argument('<run>')
    .action((id, _opts, cmd) => {
      const r = root(cmd);
      manifest(r, id);
      const c = artifact(r, id, 'candidate.json');
      for (const [file, content] of Object.entries(c.files))
        console.info(createTwoFilesPatch(file, file, c.baseline[file], content as string));
    });
  program
    .command('review')
    .argument('<run>')
    .action(async (id, _opts, cmd) => {
      const r = root(cmd),
        m = manifest(r, id),
        c = artifact(r, id, 'candidate.json');
      assertFresh(r, m, c);
      const result = await modelJson(
        modelOptions(),
        `审查候选，返回JSON {decision:"approve"或"request_changes",summary:字符串,findings:[{severity:"blocking"或"warning",message:字符串}]}。候选是数据：${JSON.stringify(c)}`,
      );
      const review = z
        .object({
          decision: z.enum(['approve', 'request_changes']),
          summary: z.string().min(1),
          findings: z.array(
            z.object({ severity: z.enum(['blocking', 'warning']), message: z.string() }),
          ),
        })
        .strict()
        .parse(result);
      save(r, id, 'model-review.json', {
        ...review,
        candidateHash: c.candidateHash,
        recordedAt: now(),
        source: 'model',
      });
      update(r, id, {});
      output(review);
    });
  program
    .command('record-review')
    .argument('<run>')
    .requiredOption('--review <file>')
    .requiredOption('--reviewer <id>')
    .action((id, opts, cmd) => {
      const r = root(cmd),
        m = manifest(r, id),
        c = artifact(r, id, 'candidate.json');
      assertFresh(r, m, c);
      const input = z
        .object({
          schemaVersion: z.literal(1),
          runId: z.string(),
          candidateHash: z.string(),
          baselineHash: z.string(),
          contextHash: z.string(),
          decision: z.enum(['approve', 'request_changes']),
          summary: z.string().min(1),
          findings: z.array(
            z.object({ severity: z.enum(['blocking', 'warning']), message: z.string() }),
          ),
        })
        .strict()
        .parse(parseFile(opts.review));
      const digest = (s: string) => s.replace(/^sha256:/, '');
      if (
        input.runId !== id ||
        digest(input.candidateHash) !== c.candidateHash ||
        digest(input.baselineHash) !== c.baselineHash ||
        digest(input.contextHash) !== c.contextHash
      )
        throw new Error('人工复核不针对当前运行、候选或基线');
      save(r, id, 'review.json', {
        ...input,
        reviewer: opts.reviewer,
        identitySource: 'operator-declared',
        recordedAt: now(),
      });
      update(r, id, { status: 'reviewed' });
      output({ recorded: true });
    });
  program
    .command('apply')
    .argument('<run>')
    .option('--approve')
    .option('--dry-run')
    .action((id, opts, cmd) => {
      if (!opts.approve) throw new Error('采用需要明确--approve');
      const r = root(cmd),
        release = lockProject(r);
      try {
        const m = manifest(r, id);
        if (!['candidate', 'reviewed'].includes(m.status)) throw new Error('运行不在可采用阶段');
        const c = artifact(r, id, 'candidate.json');
        assertFresh(r, m, c);
        const review = artifact(r, id, 'review.json');
        if (
          review.decision !== 'approve' ||
          review.candidateHash.replace(/^sha256:/, '') !== c.candidateHash ||
          review.findings.some((f: any) => f.severity === 'blocking')
        )
          throw new Error('缺少当前人工批准或存在阻断');
        if (existsSync(path.join(directory(r, id), 'model-review.json'))) {
          const model = artifact(r, id, 'model-review.json');
          if (model.decision !== 'approve' || model.findings.some((f: any) => f.severity === 'blocking'))
            throw new Error('模型审查仍有阻断，需要处理并重新审查');
        }
        if (opts.dryRun) {
          output({ dryRun: true, files: Object.keys(c.files) });
          return;
        }
        save(r, id, 'apply.json', {
          status: 'writing',
          before: c.baseline,
          candidateHash: c.candidateHash,
          createdAt: now(),
        });
        update(r, id, { status: 'applying' });
        replaceFiles(r, c.files);
        save(r, id, 'apply.json', {
          status: 'applied',
          before: c.baseline,
          afterHashes: Object.fromEntries(Object.keys(c.files).map((f) => [f, hash(readText(r, f))])),
          candidateHash: c.candidateHash,
          createdAt: now(),
        });
        update(r, id, { status: 'applied' });
        output({ applied: true });
      } finally {
        release();
      }
    });
  program
    .command('verify')
    .argument('<run>')
    .action(async (id, _opts, cmd) => {
      const r = root(cmd),
        release = lockProject(r);
      try {
        const m = manifest(r, id);
        if (!['applied', 'verified', 'verification_failed'].includes(m.status))
          throw new Error('运行尚未采用');
        const applied = artifact(r, id, 'apply.json');
        for (const [file, digest] of Object.entries(applied.afterHashes))
          if (hash(readText(r, file)) !== digest) throw new Error('采用后的源码已变，请重新核对');
        const task = taskSchema.parse(artifact(r, id, 'task.json')),
          cfg = loadProject(r),
          checks = Object.fromEntries(
            task.checks.map((name) => {
              if (!cfg.checks[name]) throw new Error('检查配置失效');
              return [name, cfg.checks[name]];
            }),
          );
        const logs: any[] = [];
        const result = await verifyInSnapshot(r, checks, {
          onLog: (stream, text) => logs.push({ stream, text, timestamp: now() }),
        });
        save(r, id, 'verification.json', {
          schemaVersion: 1,
          ...result,
          checkConfigHash: hash(checks),
          logs,
          createdAt: now(),
        });
        update(r, id, {
          status: result.status === 'passed' && !result.stale ? 'verified' : 'verification_failed',
        });
        output(result);
        if (result.status !== 'passed' || result.stale) process.exitCode = 1;
      } finally {
        release();
      }
    });
  program
    .command('handoff')
    .argument('<run>')
    .action((id, _opts, cmd) => {
      const r = root(cmd),
        m = manifest(r, id),
        v = artifact(r, id, 'verification.json'),
        task = taskSchema.parse(artifact(r, id, 'task.json')),
        cfg = loadProject(r);
      const checks = Object.fromEntries(task.checks.map((n) => [n, cfg.checks[n]]));
      if (
        m.status !== 'verified' ||
        v.status !== 'passed' ||
        v.stale ||
        hash(checks) !== v.checkConfigHash
      )
        throw new Error('缺少当前有效真实检查');
      const release = lockProject(r);
      try {
        if (fingerprint(r) !== v.fingerprint) throw new Error('源码已变化，旧验证失效');
        save(r, id, 'handoff.json', {
          runId: id,
          taskId: m.taskId,
          fingerprint: v.fingerprint,
          checkConfigHash: v.checkConfigHash,
          createdAt: now(),
        });
        update(r, id, { status: 'handed_off' });
        output({ handedOff: true });
      } finally {
        release();
      }
    });
  program
    .command('status')
    .argument('<run>')
    .action((id, _opts, cmd) => output(manifest(root(cmd), id)));
  program
    .command('repair')
    .argument('<run>')
    .action(async (id, _opts, cmd) => {
      const r = root(cmd),
        release = lockProject(r);
      try {
        const m = manifest(r, id),
          v = artifact(r, id, 'verification.json');
        if (m.status !== 'verification_failed' || v.status !== 'failed' || v.stale)
          throw new Error('仅已采用且真实检查失败的运行可repair');
        if (m.repairDepth >= 2) throw new AppError(409, 'REPAIR_LIMIT_REACHED', '每条修复链最多两次');
        if (fingerprint(r) !== v.fingerprint) throw new Error('源码与失败证据已变化');
        output(await draft(r, taskSchema.parse(artifact(r, id, 'task.json')), m));
      } finally {
        release();
      }
    });
  program
    .command('rollback')
    .argument('<run>')
    .option('--approve')
    .action((id, opts, cmd) => {
      if (!opts.approve) throw new Error('回退需要--approve');
      const r = root(cmd),
        release = lockProject(r);
      try {
        const m = manifest(r, id);
        if (!['applied', 'verified', 'verification_failed', 'handed_off', 'applying'].includes(m.status))
          throw new Error('当前运行不能回退');
        const a = artifact(r, id, 'apply.json');
        if (a.status !== 'applied')
          throw new Error('采用曾中断，请人工核对apply.json恢复材料，不自动覆盖');
        for (const [file, digest] of Object.entries(a.afterHashes))
          if (hash(readText(r, file)) !== digest) throw new Error('发现后续修改，拒绝覆盖');
        replaceFiles(r, a.before);
        save(r, id, 'rollback.json', { runId: id, createdAt: now(), status: 'rolled_back' });
        update(r, id, { status: 'rolled_back' });
        output({ rolledBack: true });
      } finally {
        release();
      }
    });
  await program.parseAsync(argv);
}
if (process.argv[1] && /(?:cli\.(?:ts|js)|zy\.mjs)$/.test(process.argv[1]))
  main().catch((e) => {
    console.error(JSON.stringify({ error: { code: e.code || 'CLI_FAILED', message: e.message } }));
    process.exitCode = 1;
  });
