import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../apps/api/src/config.js';
import { openDb, migrate, audit } from '../apps/api/src/db.js';
import { uid, now, authorizedRoot } from '@zy/core';

// Optional, additive local demo. Never reset user passwords or existing projects.
const cfg = config();
const db = openDb(cfg.DB_PATH);
try {
  migrate(db);
  const owner = db
    .prepare(
      `SELECT m.workspace_id, m.user_id FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE m.role='product_owner' AND m.enabled=1 AND u.enabled=1 AND u.admin=1 ORDER BY m.workspace_id LIMIT 1`,
    )
    .get() as any;
  if (!owner) throw new Error('请先初始化管理员及工作区');
  const existing = db
    .prepare('SELECT id FROM projects WHERE workspace_id=? AND name=?')
    .get(owner.workspace_id, '任务清单 · 操作演示') as any;
  if (existing) {
    console.info('演示项目已存在，保留所有数据：' + existing.id);
  } else {
    await db.backup(cfg.DB_PATH + '.before-demo-' + Date.now() + '.sqlite');
    const projectId = uid('prj');
    const root = path.join(cfg.allowedRoots[0]!, 'demo-' + projectId);
    mkdirSync(cfg.allowedRoots[0]!, { recursive: true });
    authorizedRoot(cfg.allowedRoots[0]!, cfg.allowedRoots);
    mkdirSync(path.join(root, '.zy'), { recursive: true });
    authorizedRoot(root, cfg.allowedRoots);
    const checks = {
      test: { command: process.execPath, args: ['--test', 'tasks.test.mjs'], timeoutMs: 10000 },
    };
    writeFileSync(
      path.join(root, '.zy/project.json'),
      JSON.stringify({ schemaVersion: 1, projectId, checks }, null, 2),
    );
    writeFileSync(
      path.join(root, 'tasks.mjs'),
      `export function addTask(tasks, title) {
  if (!title.trim()) throw new Error('任务标题不能为空');
  return [...tasks, { title: title.trim(), completed: false }];
}
export function searchTasks(tasks, keyword) { return tasks.filter(t => t.title.includes(keyword)); }
`,
    );
    writeFileSync(
      path.join(root, 'tasks.test.mjs'),
      `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addTask, searchTasks } from './tasks.mjs';
test('新增任务与标题去空格', () => { assert.deepEqual(addTask([], ' 申报书 '), [{ title: '申报书', completed: false }]); });
test('空标题拒绝', () => { assert.throws(() => addTask([], '   ')); });
test('标题搜索', () => { assert.equal(searchTasks(addTask([], '申报书'), '申报').length, 1); });
`,
    );
    writeFileSync(
      path.join(root, 'README.md'),
      '# 任务清单演示工程\n\n演示用的独立任务函数与三个真实 Node 测试，不是完整任务清单网页。可在平台查看需求、编辑草稿和配置检查。\n',
    );
    db.transaction(() => {
      db.prepare(
        'INSERT INTO projects(id,workspace_id,name,description,source,checks) VALUES(?,?,?,?,?,?)',
      ).run(
        projectId,
        owner.workspace_id,
        '任务清单 · 操作演示',
        '演示数据：可编辑需求、确认范围；源码附三个实际 Node 测试。未伪造审批或发布记录。',
        root,
        JSON.stringify(checks),
      );
      const changeId = uid('chg');
      db.prepare('INSERT INTO changes(id,project_id,document,created_at) VALUES(?,?,?,?)').run(
        changeId,
        projectId,
        JSON.stringify({
          title: '演示：新增任务与标题搜索',
          description:
            '独立演示工程已实现新增与搜索函数。请先确认需求，再由研发成员记录实现任务、关联真实依据并执行检查，独立审查后发布。',
          businessOwner: '平台操作演示',
          ownerId: owner.user_id,
          risk: 'low',
          plannedDate: null,
          acceptanceCriteria: [
            { id: 'demo-a1', text: '新增任务时去除标题两端空格' },
            { id: 'demo-a2', text: '空白标题拒绝新增' },
            { id: 'demo-a3', text: '按标题关键词搜索任务' },
          ],
          tasks: [],
          evidence: [],
          participants: [],
          discussions: [],
        }),
        now(),
      );
      audit(
        db,
        owner.workspace_id,
        owner.user_id,
        'demo.created',
        { projectId, changeId },
        projectId,
        changeId,
      );
    })();
    console.info(
      JSON.stringify({
        projectId,
        sourcePath: root,
        message: '演示项目与需求已写入 SQLite，未修改已有业务数据',
      }),
    );
  }
} finally {
  db.close();
}
