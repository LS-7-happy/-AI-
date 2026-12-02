import { config } from '../apps/api/src/config.js';
import { openDb } from '../apps/api/src/db.js';
import { passwordHash } from '../apps/api/src/security.js';
import { passwordSchema } from '@zy/contracts';
import { uid } from '@zy/core';
const password = passwordSchema.parse(process.env.ADMIN_INITIAL_PASSWORD);
const account = process.env.ADMIN_ACCOUNT;
if (!account) throw new Error('请通过环境提供ADMIN_ACCOUNT和ADMIN_INITIAL_PASSWORD，不要写入仓库');
const db = openDb(config().DB_PATH);
try {
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM users WHERE account=?').get(account))
      throw new Error('账号已存在，不覆盖');
    const id = uid('usr'),
      wid = uid('ws');
    db.prepare('INSERT INTO users(id,account,name,password,admin) VALUES(?,?,?,?,1)').run(
      id,
      account,
      '实例管理员',
      passwordHash(password),
    );
    db.prepare('INSERT INTO workspaces VALUES(?,?)').run(
      wid,
      process.env.INITIAL_WORKSPACE_NAME || '研发工作区',
    );
    db.prepare('INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,?)').run(
      wid,
      id,
      'product_owner',
    );
    console.info(JSON.stringify({ userId: id, workspaceId: wid, mustChangePassword: true }));
  })();
} finally {
  db.close();
}
