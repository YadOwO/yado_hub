/**
 * 连库测试用：给测试库执行全部迁移。只给 *.db.test.ts 用，线上迁移走 drizzle-kit。
 */
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';

import { db } from './index.js';

/** 排队用的 advisory lock 编号，只要和业务里的不重就行 */
const TEST_MIGRATION_LOCK = 20_261_224;

/** 执行全部迁移。测试文件是并行跑的，先拿锁再迁移，免得几个文件同时在空库里建同一张表 */
export async function migrateTestDatabase(): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${TEST_MIGRATION_LOCK})`);
    await migrate(db, { migrationsFolder: 'drizzle', migrationsSchema: 'yado_hub', migrationsTable: '__drizzle_migrations' });
  });
}
