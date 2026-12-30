/**
 * 皮肤的读写测试：没设过、设置、改掉、关掉，两个产品互不影响。
 *
 * 要一个专门用来测试的空 Postgres：设 TEST_DATABASE_URL 才运行，没设时整组跳过。**不要指向 dev 或线上的库**。
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

/** 测试库地址；没设时跳过 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? '';
/** 是否跳过 */
const shouldSkip = testDatabaseUrl === '';

process.env.DATABASE_URL = shouldSkip ? 'postgres://unused:unused@127.0.0.1:1/unused' : testDatabaseUrl;
process.env.LOGTO_ISSUER = 'https://accounts.example.invalid/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.example.invalid/hub';

const { db, closeDb } = await import('../../db/index.js');
const { migrateTestDatabase } = await import('../../db/test-migrate.js');
const { appSkins } = await import('../../db/schema.js');
const { readAdminSkin, readCurrentSkin, setSkin } = await import('./service.js');

describe('皮肤读写', { skip: shouldSkip }, () => {
  before(async () => {
    await migrateTestDatabase();
    await db.delete(appSkins);
  });
  after(closeDb);

  it('没设过时什么都不显示', async () => {
    assert.deepEqual(await readCurrentSkin('yadoa'), { skin: null, lastDay: null });
    assert.equal((await readAdminSkin('yadoa')).updatedAt, null);
  });

  it('设上、换掉、关掉都马上生效，日期原样存取', async () => {
    const set = await setSkin('yadoa', { skin: 'new-year-2027', lastDay: '2099-01-31' }, 'admin');
    assert.equal(set.lastDay, '2099-01-31');
    assert.notEqual(set.updatedAt, null);
    assert.deepEqual(await readCurrentSkin('yadoa'), { skin: 'new-year-2027', lastDay: '2099-01-31' });

    await setSkin('yadoa', { skin: 'christmas', lastDay: null }, 'admin');
    assert.deepEqual(await readCurrentSkin('yadoa'), { skin: 'christmas', lastDay: null });
    assert.deepEqual(await readCurrentSkin('yadoi'), { skin: null, lastDay: null });

    await setSkin('yadoa', { skin: null, lastDay: null }, 'admin');
    assert.deepEqual(await readCurrentSkin('yadoa'), { skin: null, lastDay: null });
  });
});
