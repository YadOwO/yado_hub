/**
 * 皮肤的管理端路由（给 yado_console 用），挂在 /v1/admin/skins 下，每条都挂 requireAuth 与 requireAdmin。
 *
 * 两台服务器各管各的，美国和大陆可以显示不一样的。
 */
import { createRoute } from '@hono/zod-openapi';

import { requireAdmin } from '../../middleware/admin.js';
import { requireAuth } from '../../middleware/auth.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import { AdminSkinSchema, SetSkinSchema, SkinProductParamsSchema } from './schemas.js';
import { readAdminSkin, setSkin } from './service.js';

/** 皮肤管理端子应用 */
const app = createApp();

/** 每条路由都可能返回的鉴权错误 */
const authErrors = { 401: jsonError('未通过身份校验'), 403: jsonError('不是管理员') };

app.openapi(
  createRoute({
    method: 'get',
    path: '/{product}',
    tags: ['admin'],
    summary: '皮肤设置',
    description: '到期的也照原样返回；options 是能选的皮肤。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { params: SkinProductParamsSchema },
    responses: {
      200: { description: '现在的设置', content: { 'application/json': { schema: AdminSkinSchema } } },
      400: jsonError('产品代号不对'),
      ...authErrors,
    },
  }),
  async (c) => c.json(await readAdminSkin(c.req.valid('param').product), 200),
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/{product}',
    tags: ['admin'],
    summary: '换皮肤',
    description: '马上生效，App 下次打开或回到前台时换上。skin 为 null 时什么都不显示。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: {
      params: SkinProductParamsSchema,
      body: { required: true, content: { 'application/json': { schema: SetSkinSchema } } },
    },
    responses: {
      200: { description: '改好后的设置', content: { 'application/json': { schema: AdminSkinSchema } } },
      400: jsonError('没有这个皮肤，或结束日期已经过了'),
      ...authErrors,
    },
  }),
  async (c) => c.json(await setSkin(c.req.valid('param').product, c.req.valid('json'), c.get('userId')), 200),
);

export default app;
