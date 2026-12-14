/**
 * 个人资料路由测试：用 createProfileRoutes 换掉鉴权与业务实现，不需要数据库、OSS 与 Logto；限流用线上同一个中间件。
 *
 * routes.ts 的默认导出会加载 config/env.ts，所以先补齐必填的环境变量再动态 import。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createMiddleware } from 'hono/factory';

import { contentRejected, handleError } from '../../shared/errors.js';
import type { AppEnv } from '../../types.js';

process.env.DATABASE_URL = 'postgres://nobody:nobody@127.0.0.1:1/none';
process.env.LOGTO_ISSUER = 'https://accounts.example.invalid/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.yado1225.top/hub';

const { createProfileRoutes } = await import('./routes.js');
const { avatarRateLimit } = await import('../../middleware/rate-limit.js');

/** 假鉴权：用户 ID 取请求头 X-Test-User */
const fakeAuth = createMiddleware<AppEnv>(async (c, next) => {
  c.set('userId', c.req.header('X-Test-User') ?? 'user_1');
  await next();
});

/** 不限流的中间件 */
const noRateLimit = createMiddleware<AppEnv>(async (_c, next) => {
  await next();
});

/** 业务实现收到的调用 */
interface ICalls {
  avatars: Array<{ product: string; userId: string; size: number; head: number[] }>;
  names: Array<{ product: string; userId: string; name: string | null }>;
}

/** 建一个挂好假依赖的应用；changeName 可以换成抛错的实现 */
function buildApp(
  options: { avatarRateLimit?: typeof noRateLimit; rejectName?: boolean } = {},
): { app: ReturnType<typeof createProfileRoutes>; calls: ICalls } {
  const calls: ICalls = { avatars: [], names: [] };
  const app = createProfileRoutes({
    auth: fakeAuth,
    avatarRateLimit: options.avatarRateLimit ?? noRateLimit,
    nameRateLimit: noRateLimit,
    changeAvatar: (product, userId, jpeg) => {
      calls.avatars.push({ product, userId, size: jpeg.length, head: [...jpeg.slice(0, 3)] });
      return Promise.resolve({ avatarUrl: `https://avatar.example/${userId}.jpg` });
    },
    changeName: (product, userId, name) => {
      if (options.rejectName === true) {
        return Promise.reject(contentRejected('name'));
      }
      calls.names.push({ product, userId, name });
      return Promise.resolve({ name: name === '' ? null : name });
    },
  });
  app.onError(handleError);
  return { app, calls };
}

/** 一个最小的「JPEG」 */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

/** 发一次换头像 */
function putAvatar(app: ReturnType<typeof createProfileRoutes>, body: Uint8Array, userId = 'user_1'): Promise<Response> {
  return Promise.resolve(
    app.request('/yadoa/avatar', {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', 'X-Test-User': userId },
      body,
    }),
  );
}

/** 发一次改昵称 */
function putName(app: ReturnType<typeof createProfileRoutes>, body: unknown, product = 'yadoa'): Promise<Response> {
  return Promise.resolve(
    app.request(`/${product}/name`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('PUT /v1/profile/{product}/avatar', () => {
  it('把请求体原样交给业务实现，返回 avatarUrl', async () => {
    const { app, calls } = buildApp();
    const response = await putAvatar(app, JPEG);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { avatarUrl: 'https://avatar.example/user_1.jpg' });
    assert.deepEqual(calls.avatars, [{ product: 'yadoa', userId: 'user_1', size: 6, head: [0xff, 0xd8, 0xff] }]);
  });

  it('超过 1 MiB 返回 413 PAYLOAD_TOO_LARGE，业务实现收不到', async () => {
    const { app, calls } = buildApp();
    const response = await putAvatar(app, new Uint8Array(1_048_577));
    assert.equal(response.status, 413);
    const body: unknown = await response.json();
    assert.ok(typeof body === 'object' && body !== null && 'code' in body);
    assert.equal(body.code, 'PAYLOAD_TOO_LARGE');
    assert.deepEqual(calls.avatars, []);
  });

  it('产品代号不对时返回 400', async () => {
    const { app } = buildApp();
    const response = await app.request('/yadox/avatar', { method: 'PUT', body: JPEG });
    assert.equal(response.status, 400);
  });

  it('每个用户每分钟最多 5 次，第 6 次返回 429 per_minute；各用户分开计数', async () => {
    const { app } = buildApp({ avatarRateLimit });
    for (let index = 0; index < 5; index += 1) {
      assert.equal((await putAvatar(app, JPEG, 'rate_user')).status, 200);
    }
    const limited = await putAvatar(app, JPEG, 'rate_user');
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), {
      code: 'TOO_MANY_REQUESTS',
      message: '操作过于频繁，请稍后再试',
      details: { rule: 'per_minute' },
    });
    assert.equal((await putAvatar(app, JPEG, 'other_user')).status, 200);
  });
});

describe('PUT /v1/profile/{product}/name', () => {
  it('去掉首尾空白后交给业务实现；null 原样传', async () => {
    const { app, calls } = buildApp();
    assert.deepEqual(await (await putName(app, { name: '  小芽 ' })).json(), { name: '小芽' });
    assert.deepEqual(await (await putName(app, { name: null })).json(), { name: null });
    assert.deepEqual(
      calls.names.map((call) => call.name),
      ['小芽', null],
    );
  });

  it('超过 128 个字符、含控制字符、缺字段时返回 400', async () => {
    const { app, calls } = buildApp();
    for (const body of [{ name: 'x'.repeat(129) }, { name: 'a\nb' }, {}, { name: 1 }]) {
      assert.equal((await putName(app, body)).status, 400, JSON.stringify(body));
    }
    // 去掉首尾空白后正好 128 个字符可以
    assert.equal((await putName(app, { name: ` ${'x'.repeat(128)} ` })).status, 200);
    assert.equal(calls.names.length, 1);
  });

  it('审核没通过返回 422 CONTENT_REJECTED，details.field 为 name', async () => {
    const { app } = buildApp({ rejectName: true });
    const response = await putName(app, { name: '小芽' });
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), {
      code: 'CONTENT_REJECTED',
      message: '这个名字不能用，换一个试试',
      details: { field: 'name' },
    });
  });
});
