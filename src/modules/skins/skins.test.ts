/**
 * 皮肤：什么时候算到期、管理端填的内容怎么检查、公开接口不要登录。都不连数据库。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// 间接加载 config/env.ts，它在导入时就校验环境变量，所以必须先设好再动态导入；数据库是假地址，不会真的连
process.env.DATABASE_URL = 'postgres://yado:yado@127.0.0.1:1/yado';
process.env.LOGTO_ISSUER = 'https://accounts.example.test/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.example.test/hub';
process.env.AUTH_DEV_BYPASS = 'false';
process.env.NODE_ENV = 'test';

const { currentSkinOf, isDayOverEverywhere, normalizeSkin } = await import('./service.js');
const { createSkinRoutes, SKINS_CACHE_CONTROL } = await import('./routes.js');
const { SetSkinSchema } = await import('./schemas.js');
const { default: app } = await import('../../app.js');
const { AppError, handleError } = await import('../../shared/errors.js');
const { createApp } = await import('../../shared/openapi.js');

/** 判断错误的状态码 */
const hasStatus = (status: number) => (error: unknown) => error instanceof AppError && error.status === status;

describe('显示到哪一天', () => {
  it('到全世界都过完这一天才算到期', () => {
    // UTC-12 的 1 月 31 日到 UTC 2 月 1 日 12 点才过完
    assert.equal(isDayOverEverywhere('2027-01-31', new Date('2027-02-01T11:59:59Z')), false);
    assert.equal(isDayOverEverywhere('2027-01-31', new Date('2027-02-01T12:00:00Z')), true);
  });

  it('没设过、设成不显示、到期了都什么都不返回', () => {
    const now = new Date('2027-02-02T00:00:00Z');
    const none = { skin: null, lastDay: null };
    assert.deepEqual(currentSkinOf(undefined, now), none);
    assert.deepEqual(currentSkinOf(none, now), none);
    assert.deepEqual(currentSkinOf({ skin: 'new-year-2027', lastDay: '2027-01-31' }, now), none);
  });

  it('没到期，或没填日期时照常返回', () => {
    const now = new Date('2027-01-31T20:00:00Z');
    const dated = { skin: 'new-year-2027', lastDay: '2027-01-31' };
    const open = { skin: 'christmas', lastDay: null };
    assert.deepEqual(currentSkinOf(dated, now), dated);
    assert.deepEqual(currentSkinOf(open, now), open);
  });
});

describe('管理端填的内容', () => {
  const now = new Date('2027-01-05T00:00:00Z');

  it('只收这个产品登记过的皮肤', () => {
    assert.deepEqual(normalizeSkin('yadoa', { skin: 'new-year-2027', lastDay: null }, now), { skin: 'new-year-2027', lastDay: null });
    assert.throws(() => normalizeSkin('yadoa', { skin: 'halloween', lastDay: null }, now), hasStatus(400));
    assert.throws(() => normalizeSkin('yadoi', { skin: 'christmas', lastDay: null }, now), hasStatus(400));
  });

  it('已经过完的日期不收；不显示时不留日期', () => {
    assert.throws(() => normalizeSkin('yadoa', { skin: 'christmas', lastDay: '2027-01-03' }, now), hasStatus(400));
    assert.deepEqual(normalizeSkin('yadoa', { skin: null, lastDay: '2027-01-31' }, now), { skin: null, lastDay: null });
  });

  it('日期必须是真的日子', () => {
    assert.equal(SetSkinSchema.safeParse({ skin: 'christmas', lastDay: '2027-01-31' }).success, true);
    assert.equal(SetSkinSchema.safeParse({ skin: 'christmas', lastDay: '2027-02-30' }).success, false);
    assert.equal(SetSkinSchema.safeParse({ skin: 'christmas', lastDay: '2027/01/31' }).success, false);
  });
});

describe('接口', () => {
  const current = { skin: 'new-year-2027', lastDay: '2027-01-31' };
  const routes = createApp();
  routes.onError(handleError);
  routes.route('/v1/skins', createSkinRoutes({ readCurrent: (product) => Promise.resolve(product === 'yadoa' ? current : { skin: null, lastDay: null }) }));

  it('不带 Authorization 也能取，带缓存头', async () => {
    const response = await routes.request('/v1/skins/yadoa');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), SKINS_CACHE_CONTROL);
    assert.deepEqual(await response.json(), current);
  });

  it('不认识的产品返回 400', async () => {
    assert.equal((await routes.request('/v1/skins/unknown')).status, 400);
  });

  it('管理端没登录时读写都是 401', async () => {
    assert.equal((await app.request('/v1/admin/skins/yadoa')).status, 401);
    const response = await app.request('/v1/admin/skins/yadoa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(current),
    });
    assert.equal(response.status, 401);
  });
});
