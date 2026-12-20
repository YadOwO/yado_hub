/**
 * 管理端查询 Logto 用户资料路由（给 yado_console 用，不向普通用户开放），挂在 /v1/admin/users 下。
 *
 * 使用 POST /lookup 把 userIds 放在请求体里，避免用户 ID 进 nginx / 代理访问日志的查询串。
 * 路由依次挂 requireAuth 与 requireAdmin，非管理员返回 403。
 */
import { createRoute } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';

import { env } from '../../config/env.js';
import { requireAdmin } from '../../middleware/admin.js';
import { requireAuth } from '../../middleware/auth.js';
import { serviceNotConfigured } from '../../shared/errors.js';
import {
  createLogtoManagementClient,
  type ILogtoManagementClient,
} from '../../shared/logto-management.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import type { AppEnv } from '../../types.js';
import {
  AdminUsersLookupRequestSchema,
  AdminUsersLookupResponseSchema,
  lookupLogtoUsers,
} from './users-lookup.js';

/** 路由依赖（测试时可注入假鉴权与假 Logto 客户端，不连真实数据库与上游） */
export interface IAdminUsersRoutesDeps {
  auth: MiddlewareHandler<AppEnv>;
  admin: MiddlewareHandler<AppEnv>;
  logto: Pick<ILogtoManagementClient, 'getUserSummary'> | null;
}

/** 构造管理端用户资料查询子应用 */
export function createAdminUsersRoutes(deps: IAdminUsersRoutesDeps): ReturnType<typeof createApp> {
  const app = createApp();

  const lookupRoute = createRoute({
    method: 'post',
    path: '/lookup',
    tags: ['admin'],
    summary: '批量查询 Logto 用户资料',
    description:
      '管理员按 Logto 用户 ID（sub）批量查询用户名、昵称、主邮箱和最近登录时间，供管理端展示身份；' +
      '已注销或不存在的用户不会出现在返回的 users 映射中。仅管理员可调用。',
    middleware: [deps.auth, deps.admin] as const,
    security: [{ Bearer: [] }],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: AdminUsersLookupRequestSchema } },
      },
    },
    responses: {
      200: {
        description: '查询到的用户资料映射',
        content: { 'application/json': { schema: AdminUsersLookupResponseSchema } },
      },
      400: jsonError('请求参数校验失败'),
      401: jsonError('未通过身份校验'),
      403: jsonError('不是管理员'),
      502: jsonError('调用 Logto Management API 失败'),
      503: jsonError('服务端未配置 Logto Management API'),
    },
  });

  app.openapi(lookupRoute, async (c) => {
    if (deps.logto === null) {
      throw serviceNotConfigured('未配置 Logto Management API，无法查询用户资料');
    }
    const { userIds } = c.req.valid('json');
    const users = await lookupLogtoUsers(deps.logto, userIds);
    return c.json({ users }, 200);
  });

  return app;
}

/** 进程内复用的 Logto Management API 客户端，共享 M2M token 缓存；没配 M2M 凭证时为 null */
const logtoClient = env.logtoManagement === null ? null : createLogtoManagementClient(env.logtoManagement);

export default createAdminUsersRoutes({
  auth: requireAuth,
  admin: requireAdmin,
  logto: logtoClient,
});
