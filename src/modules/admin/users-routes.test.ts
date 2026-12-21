/**
 * 管理端用户资料查询路由测试：验证管理员鉴权（非管理员 403）、未配置 M2M 返回 503、管理员正常返回用户资料与 OpenAPI 契约。
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { createMiddleware } from 'hono/factory';

import { handleError } from '../../shared/errors.js';
import type { ILogtoUserSummary } from '../../shared/logto-management.js';
import type { AppEnv } from '../../types.js';

process.env.DATABASE_URL = 'postgres://nobody:nobody@127.0.0.1:1/none';
process.env.LOGTO_ISSUER = 'https://accounts.example.invalid/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.yado1225.top/hub';
process.env.ADMIN_USER_IDS = 'admin-1';

const { createAdminUsersRoutes } = await import('./users-routes.js');
const { requireAdmin } = await import('../../middleware/admin.js');
const { default: mainApp } = await import('../../app.js');
const { closeDb } = await import('../../db/index.js');

after(async () => {
  await closeDb();
});

/** 假鉴权：按 X-Test-User 写入 userId */
const fakeAuth = createMiddleware<AppEnv>(async (c, next) => {
  c.set('userId', c.req.header('X-Test-User') ?? '');
  await next();
});

describe('POST /v1/admin/users/lookup', () => {
  it('未登录访问主应用返回 401，并列在 openapi.json 中', async () => {
    const res = await mainApp.request('/v1/admin/users/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userIds: ['u1'] }),
    });
    assert.equal(res.status, 401);

    const doc: unknown = await (await mainApp.request('/openapi.json')).json();
    assert.ok(typeof doc === 'object' && doc !== null && 'paths' in doc);
    const paths: unknown = doc.paths;
    assert.ok(typeof paths === 'object' && paths !== null);
    assert.ok('/v1/admin/users/lookup' in paths);
  });

  it('非管理员返回 403，不调用 Logto', async () => {
    let called = false;
    const routes = createAdminUsersRoutes({
      auth: fakeAuth,
      admin: requireAdmin,
      logto: {
        async getUserSummary(): Promise<ILogtoUserSummary | null> {
          called = true;
          return null;
        },
      },
    });
    routes.onError(handleError);

    const res = await routes.request('/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Test-User': 'normal-user' },
      body: JSON.stringify({ userIds: ['u1'] }),
    });
    assert.equal(res.status, 403);
    assert.equal(called, false);
  });

  it('未配置 Logto Management API 时返回 503', async () => {
    const routes = createAdminUsersRoutes({
      auth: fakeAuth,
      admin: requireAdmin,
      logto: null,
    });
    routes.onError(handleError);

    const res = await routes.request('/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Test-User': 'admin-1' },
      body: JSON.stringify({ userIds: ['u1'] }),
    });
    assert.equal(res.status, 503);
  });

  it('管理员可批量查询资料，已注销用户省略', async () => {
    const routes = createAdminUsersRoutes({
      auth: fakeAuth,
      admin: requireAdmin,
      logto: {
        async getUserSummary(userId: string): Promise<ILogtoUserSummary | null> {
          if (userId === 'u2') return null;
          return {
            id: userId,
            username: 'yado_fan',
            name: '芽豆用户',
            primaryEmail: 'fan@example.com',
            lastSignInAt: '2026-12-20T05:00:00.000Z',
            createdAt: '2026-10-01T00:00:00.000Z',
          };
        },
      },
    });
    routes.onError(handleError);

    const res = await routes.request('/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Test-User': 'admin-1' },
      body: JSON.stringify({ userIds: ['u1', 'u2'] }),
    });
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assert.deepEqual(body, {
      users: {
        u1: {
          id: 'u1',
          username: 'yado_fan',
          name: '芽豆用户',
          primaryEmail: 'fan@example.com',
          lastSignInAt: '2026-12-20T05:00:00.000Z',
          createdAt: '2026-10-01T00:00:00.000Z',
        },
      },
    });
  });
});
