/**
 * 公告的用户端路由，挂在 /v1/announcements 下。
 *
 * 分公开和登录两组：没登录的人只能取「发给所有人」的公告、只记总数；登录后走 /mine 和 /events，按人记看过没有、点了什么。
 * 公开的两个接口不含任何用户数据，也不收账号和设备标识；不要往公开接口里加按用户读写的东西。
 */
import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';

import { requireAuth } from '../../middleware/auth.js';
import { announcementRateLimit, giftClaimRateLimit } from '../../middleware/rate-limit.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import type { AppEnv } from '../../types.js';
import {
  AnnouncementEventSchema,
  AnnouncementListSchema,
  AnnouncementParamsSchema,
  AnnouncementProductParamsSchema,
  AnnouncementQuerySchema,
  GiftClaimResultSchema,
} from './schemas.js';
import {
  claimAnnouncementGift,
  listGuestAnnouncements,
  listUserAnnouncements,
  recordGuestEvent,
  recordUserEvent,
} from './service.js';

/** 公开列表的缓存时间：短一点，停用后很快不再弹 */
export const ANNOUNCEMENTS_CACHE_CONTROL = 'public, max-age=60';

/** 路由的依赖，测试时换成假的 */
export interface IAnnouncementRouteDeps {
  auth: MiddlewareHandler<AppEnv>;
  rateLimit: MiddlewareHandler<AppEnv>;
  claimRateLimit: MiddlewareHandler<AppEnv>;
  listForGuest: typeof listGuestAnnouncements;
  listForUser: typeof listUserAnnouncements;
  recordGuest: typeof recordGuestEvent;
  recordUser: typeof recordUserEvent;
  claim: typeof claimAnnouncementGift;
}

/** 报事件的请求体 */
const eventBody = { required: true, content: { 'application/json': { schema: AnnouncementEventSchema } } } as const;

/** 按依赖组装公告的用户端子应用 */
export function createAnnouncementRoutes(deps: IAnnouncementRouteDeps): OpenAPIHono<AppEnv> {
  const app = createApp();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/{product}',
      tags: ['announcements'],
      summary: '公告（不用登录）',
      description: '只有发给所有人的。按该弹的先后排好，App 取第一条没看过的；没有时 items 为空。',
      request: { params: AnnouncementProductParamsSchema, query: AnnouncementQuerySchema },
      responses: {
        200: { description: '当前生效的公告', content: { 'application/json': { schema: AnnouncementListSchema } } },
        400: jsonError('产品代号、版本号或语言不对'),
      },
    }),
    async (c) => {
      const { version, language } = c.req.valid('query');
      const items = await deps.listForGuest(c.req.valid('param').product, version, language);
      c.header('Cache-Control', ANNOUNCEMENTS_CACHE_CONTROL);
      return c.json({ items }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/{product}/mine',
      tags: ['announcements'],
      summary: '我的公告（登录后）',
      description: '发给所有人的，加上点名发给当前用户的；礼物领过的、不能领的不返回。',
      middleware: [deps.auth, deps.rateLimit] as const,
      security: [{ Bearer: [] }],
      request: { params: AnnouncementProductParamsSchema, query: AnnouncementQuerySchema },
      responses: {
        200: { description: '当前生效的公告', content: { 'application/json': { schema: AnnouncementListSchema } } },
        400: jsonError('产品代号、版本号或语言不对'),
        401: jsonError('未通过身份校验'),
        429: jsonError('操作过于频繁'),
      },
    }),
    async (c) => {
      const { version, language } = c.req.valid('query');
      const items = await deps.listForUser(c.get('userId'), c.req.valid('param').product, version, language);
      c.header('Cache-Control', 'private, no-store');
      return c.json({ items }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/{product}/{id}/guest-events',
      tags: ['announcements'],
      summary: '报事件（没登录）',
      description: '只给这条公告的总数加一，不记是谁。公告不存在时也返回 204。',
      request: { params: AnnouncementParamsSchema, body: eventBody },
      responses: { 204: { description: '已记下' }, 400: jsonError('参数校验失败') },
    }),
    async (c) => {
      const { product, id } = c.req.valid('param');
      await deps.recordGuest(product, id, c.req.valid('json').event);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/{product}/{id}/events',
      tags: ['announcements'],
      summary: '报事件（登录后）',
      description: '记下当前用户看到了、点了什么。可以重复报；停用之后补报的也收。',
      middleware: [deps.auth, deps.rateLimit] as const,
      security: [{ Bearer: [] }],
      request: { params: AnnouncementParamsSchema, body: eventBody },
      responses: {
        204: { description: '已记下' },
        400: jsonError('参数校验失败'),
        401: jsonError('未通过身份校验'),
        403: jsonError('报事件与注销账号同时发生、注销先完成，code 为 ACCOUNT_DELETED'),
        404: jsonError('没有这条公告，或没有发给当前用户'),
        429: jsonError('操作过于频繁'),
      },
    }),
    async (c) => {
      const { product, id } = c.req.valid('param');
      await deps.recordUser(c.get('userId'), product, id, c.req.valid('json'));
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/{product}/{id}/claim',
      tags: ['announcements'],
      summary: '领公告里的礼物',
      description: '点数、会员立即到账。重复领返回当时的结果，不重复入账；失败可以放心重试。',
      middleware: [deps.auth, deps.claimRateLimit] as const,
      security: [{ Bearer: [] }],
      request: {
        params: AnnouncementParamsSchema,
        body: { required: true, content: { 'application/json': { schema: AnnouncementEventSchema.pick({ version: true }) } } },
      },
      responses: {
        200: { description: '领到了', content: { 'application/json': { schema: GiftClaimResultSchema } } },
        400: jsonError('参数校验失败'),
        401: jsonError('未通过身份校验'),
        403: jsonError('领礼物与注销账号同时发生、注销先完成，code 为 ACCOUNT_DELETED'),
        404: jsonError('没有这条公告，或没有发给当前用户'),
        409: jsonError('已经结束、已停用，或当前账号不能领，code 为 ANNOUNCEMENT_UNAVAILABLE'),
        429: jsonError('操作过于频繁'),
        502: jsonError('没领到，可重试，code 为 GIFT_CLAIM_FAILED'),
        503: jsonError('服务端没配点数服务'),
      },
    }),
    async (c) => {
      const { product, id } = c.req.valid('param');
      return c.json(await deps.claim(c.get('userId'), product, id, c.req.valid('json').version), 200);
    },
  );

  return app;
}

/** 公告的用户端子应用 */
export default createAnnouncementRoutes({
  auth: requireAuth,
  rateLimit: announcementRateLimit,
  claimRateLimit: giftClaimRateLimit,
  listForGuest: listGuestAnnouncements,
  listForUser: listUserAnnouncements,
  recordGuest: recordGuestEvent,
  recordUser: recordUserEvent,
  claim: claimAnnouncementGift,
});
