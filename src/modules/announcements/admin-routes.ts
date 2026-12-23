/**
 * 公告的管理端路由（给 yado_console 用），挂在 /v1/admin/announcements 下，每条都挂 requireAuth 与 requireAdmin。
 *
 * 发布后不能改、不能删，只能停用。两台服务器各管各的，管理端发「都发」时分别调两台，用同一个公告 ID。
 */
import { createRoute, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';

import { env } from '../../config/env.js';
import { PRODUCT_CODES } from '../../config/products.js';
import { requireAdmin } from '../../middleware/admin.js';
import { requireAuth } from '../../middleware/auth.js';
import { badRequest, payloadTooLarge, serviceNotConfigured } from '../../shared/errors.js';
import { createLogtoManagementClient } from '../../shared/logto-management.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import { MEDIA_CONTENT_TYPES, parseMediaContentType, VIDEO_MAX_BYTES } from './media.js';
import { MAX_RESOLVE_ENTRIES, resolveUsers } from './recipients.js';
import {
  AdminAnnouncementSchema,
  AnnouncementParamsSchema,
  AnnouncementReceiptSchema,
  PublishAnnouncementSchema,
} from './schemas.js';
import {
  getAdminAnnouncement,
  listAdminAnnouncements,
  listReceipts,
  publishAnnouncement,
  stopAnnouncement,
  storeAnnouncementMedia,
} from './service.js';

/** 公告管理端子应用 */
const app = createApp();

/** 每条路由都可能返回的鉴权错误 */
const authErrors = { 401: jsonError('未通过身份校验'), 403: jsonError('不是管理员') };

/** 查 Logto 用户的客户端；没配 M2M 凭证时为 null */
const logto = env.logtoManagement === null ? null : createLogtoManagementClient(env.logtoManagement);

/** 路径里只有公告 ID */
const IdParamsSchema = AnnouncementParamsSchema.pick({ id: true });

/** 查询参数里的产品代号；路径参数的 schema 标了 in: path，不能直接拿来用 */
const ProductQuerySchema = z.enum(PRODUCT_CODES).openapi({ param: { name: 'product', in: 'query' }, description: '产品代号' });

/** 翻页参数 */
const PageQuerySchema = z.object({
  before: z.coerce.number().int().positive().optional().openapi({ description: '上一页的 nextBefore' }),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/** 翻页响应里的下一页游标 */
const nextBefore = z.number().int().nullable();

app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['admin'],
    summary: '公告列表',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { query: PageQuerySchema.extend({ product: ProductQuerySchema }) },
    responses: {
      200: {
        description: '新的在前，带统计',
        content: {
          'application/json': {
            schema: z.object({ items: z.array(AdminAnnouncementSchema), nextBefore }).openapi('AdminAnnouncementList'),
          },
        },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const { product, limit, before } = c.req.valid('query');
    return c.json(await listAdminAnnouncements(product, limit, before), 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['admin'],
    summary: '发布公告',
    description: '立即生效，发布后不能改。同一 ID 重发返回原来那条。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { body: { required: true, content: { 'application/json': { schema: PublishAnnouncementSchema } } } },
    responses: {
      200: { description: '已发布', content: { 'application/json': { schema: AdminAnnouncementSchema } } },
      400: jsonError('内容不完整、结束时间已过，或视频图片没传到这台服务器'),
      409: jsonError('同一最低版本已有一条生效中的新功能，code 为 ANNOUNCEMENT_FEATURE_EXISTS'),
      ...authErrors,
    },
  }),
  async (c) => c.json(await publishAnnouncement(c.req.valid('json'), c.get('userId')), 200),
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/media',
    tags: ['admin'],
    summary: '传公告的视频或静态图',
    description: `请求体是文件原始字节，Content-Type 为 ${MEDIA_CONTENT_TYPES.join('、')}；视频最大 2 MB，图片最大 500 KB。返回公开地址。`,
    middleware: [
      requireAuth,
      requireAdmin,
      bodyLimit({
        maxSize: VIDEO_MAX_BYTES,
        onError: () => {
          throw payloadTooLarge('视频不能超过 2 MB');
        },
      }),
    ] as const,
    security: [{ Bearer: [] }],
    request: { query: z.object({ product: ProductQuerySchema }) },
    responses: {
      200: { description: '已存好', content: { 'application/json': { schema: z.object({ url: z.url() }).openapi('AnnouncementMedia') } } },
      400: jsonError('类型不支持，或文件内容和类型对不上'),
      413: jsonError('太大'),
      502: jsonError('没存成，可重试'),
      503: jsonError('没配对象存储'),
      ...authErrors,
    },
  }),
  async (c) => {
    const contentType = parseMediaContentType(c.req.header('Content-Type'));
    if (contentType === null) {
      throw badRequest('只能传 MP4、PNG、JPEG');
    }
    const body = new Uint8Array(await c.req.arrayBuffer());
    return c.json({ url: await storeAnnouncementMedia(c.req.valid('query').product, contentType, body) }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/resolve-users',
    tags: ['admin'],
    summary: '把邮箱、用户名、用户 ID 换成用户',
    description: '批量发送前核对名单用；找不到的放在 missing 里。只查这台服务器的账号。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: {
      body: {
        required: true,
        content: {
          'application/json': {
            schema: z
              .object({ entries: z.array(z.string().trim().min(1).max(256)).min(1).max(MAX_RESOLVE_ENTRIES) })
              .openapi('ResolveUsersRequest'),
          },
        },
      },
    },
    responses: {
      200: {
        description: '核对结果',
        content: {
          'application/json': {
            schema: z
              .object({
                found: z.array(z.object({ userId: z.string(), label: z.string().openapi({ description: '昵称、用户名或邮箱' }) })),
                missing: z.array(z.string()),
              })
              .openapi('ResolveUsersResult'),
          },
        },
      },
      400: jsonError('参数校验失败'),
      502: jsonError('调 Logto 失败，可重试'),
      503: jsonError('没配 Logto Management API'),
      ...authErrors,
    },
  }),
  async (c) => {
    if (logto === null) {
      throw serviceNotConfigured('未配置 Logto Management API，无法查用户');
    }
    return c.json(await resolveUsers(logto, c.req.valid('json').entries), 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/stop',
    tags: ['admin'],
    summary: '停用公告',
    description: '马上不再弹，礼物不能再领。可重复调用，不能恢复。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { params: IdParamsSchema },
    responses: {
      200: { description: '已停用', content: { 'application/json': { schema: AdminAnnouncementSchema } } },
      404: jsonError('没有这条公告'),
      ...authErrors,
    },
  }),
  async (c) => c.json(await stopAnnouncement(c.req.valid('param').id, c.get('userId')), 200),
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/receipts',
    tags: ['admin'],
    summary: '谁看了、点了什么',
    description: '最近看到的在前。filter=unseen 时改为列出点名发给了、但还没看到的人。没登录的人只有总数，不在这里。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { params: IdParamsSchema, query: PageQuerySchema.extend({ filter: z.enum(['seen', 'unseen']).default('seen') }) },
    responses: {
      200: {
        description: '这条公告和看过的人',
        content: {
          'application/json': {
            schema: z
              .object({ announcement: AdminAnnouncementSchema, items: z.array(AnnouncementReceiptSchema), nextBefore })
              .openapi('AnnouncementReceiptList'),
          },
        },
      },
      404: jsonError('没有这条公告'),
      ...authErrors,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { filter, limit, before } = c.req.valid('query');
    const [announcement, page] = await Promise.all([
      getAdminAnnouncement(id),
      listReceipts(id, filter === 'unseen', limit, before),
    ]);
    return c.json({ announcement, ...page }, 200);
  },
);

export default app;
