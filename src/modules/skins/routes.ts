/**
 * 皮肤（节日装饰）的公开接口，挂在 /v1/skins 下。
 *
 * 不挂 requireAuth：没登录的人也要看到节日装饰。只返回皮肤代号和日期，不收、不返回任何用户数据；
 * 不要往这里加按用户读写的接口。
 */
import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';

import { createApp, jsonError } from '../../shared/openapi.js';
import type { AppEnv } from '../../types.js';
import { CurrentSkinSchema, SkinProductParamsSchema } from './schemas.js';
import { readCurrentSkin } from './service.js';

/** 响应的缓存时间：短一点，管理端改了很快生效 */
export const SKINS_CACHE_CONTROL = 'public, max-age=60';

/** 皮肤路由的依赖，测试时换成假的 */
export interface ISkinRouteDeps {
  /** 读一个产品现在显示哪个皮肤 */
  readCurrent: typeof readCurrentSkin;
}

/** 创建皮肤子应用 */
export function createSkinRoutes(deps: ISkinRouteDeps): OpenAPIHono<AppEnv> {
  const app = createApp();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/{product}',
      tags: ['skins'],
      summary: '现在显示哪个皮肤（不用登录）',
      description: 'skin 为 null 时什么都不显示。lastDay 由 App 按手机当地日期判断，过了这一天就收起。',
      request: { params: SkinProductParamsSchema },
      responses: {
        200: { description: '当前皮肤', content: { 'application/json': { schema: CurrentSkinSchema } } },
        400: jsonError('产品代号不对'),
      },
    }),
    async (c) => {
      const current = await deps.readCurrent(c.req.valid('param').product);
      c.header('Cache-Control', SKINS_CACHE_CONTROL);
      return c.json(current, 200);
    },
  );

  return app;
}

/** 接上数据库的皮肤子应用 */
export default createSkinRoutes({ readCurrent: readCurrentSkin });
