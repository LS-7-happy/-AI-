import { config } from '../apps/api/src/config.js';
import { openDb, migrate } from '../apps/api/src/db.js';
const db = openDb(config().DB_PATH);
try {
  migrate(db);
  console.info('数据库迁移完成');
} finally {
  db.close();
}
