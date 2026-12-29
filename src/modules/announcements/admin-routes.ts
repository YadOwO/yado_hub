/**
 * 公告的管理端路由（给 yado_console 用），挂在 /v1/admin/announcements 下，每条都挂 requireAuth 与 requireAdmin。
 *
 * 发布后不能改、不能删，只能停用。两台服务器各管各的，管理端发「都发」时分别调两台，用同一个公告 ID。
 */
import { createRoute, z } from '@hono/zod-openapi';

import { env } from '../../config/env.js';
import { PRODUCT_CODES } from '../../config/products.js';
import { requireAdmin } from '../../middleware/admin.js';
import { requireAuth } from '../../middleware/auth.js';
import { serviceNotConfigured } from '../../shared/errors.js';
import { createLogtoManagementClient } from '../../shared/logto-management.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import { NextBeforeSchema, PageQuerySchema } from '../../shared/pagination.js';
import { deleteDraft, listDrafts, saveDraft } from './drafts.js';
import { MEDIA_DESCRIPTION, mediaBodyLimit, mediaResponses, storeRequestMedia } from './media-request.js';
import { MAX_RESOLVE_ENTRIES, resolveUsers } from './recipients.js';
import {
  AdminAnnouncementSchema,
  AnnouncementDraftListSchema,
  AnnouncementDraftSchema,
  AnnouncementParamsSchema,
  AnnouncementReceiptSchema,
  PublishAnnouncementSchema,
  ResolveUsersResultSchema,
  SaveAnnouncementDraftSchema,
} from './schemas.js';
import {
  getAdminAnnouncement,
  listAdminAnnouncements,
  listReceipts,
  publishAnnouncement,
  stopAnnouncement,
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
            schema: z
              .object({ items: z.array(AdminAnnouncementSchema), nextBefore: NextBeforeSchema })
              .openapi('AdminAnnouncementList'),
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
    description: '立即生效，发布后不能改。正式发布前要先试发（isTrial）给自己看过，再带上 trialId。同一 ID 重发返回原来那条。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { body: { required: true, content: { 'application/json': { schema: PublishAnnouncementSchema } } } },
    responses: {
      200: { description: '已发布', content: { 'application/json': { schema: AdminAnnouncementSchema } } },
      400: jsonError('内容不完整、结束时间已过，或视频图片没传到这台服务器'),
      409: jsonError('没试发过或试发后改了内容，code 为 ANNOUNCEMENT_TRIAL_REQUIRED；同一最低版本已有一条生效中的新功能，code 为 ANNOUNCEMENT_FEATURE_EXISTS'),
      ...authErrors,
    },
  }),
  async (c) => c.json(await publishAnnouncement(c.req.valid('json'), c.get('userId')), 200),
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/drafts',
    tags: ['admin'],
    summary: '公告草稿',
    description: '最近改的在前，不分页。草稿只存在美国 hub（dev 存在 dev hub）。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { query: z.object({ product: ProductQuerySchema }) },
    responses: {
      200: { description: '草稿', content: { 'application/json': { schema: AnnouncementDraftListSchema } } },
      ...authErrors,
    },
  }),
  async (c) => c.json({ items: await listDrafts(c.req.valid('query').product) }, 200),
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/drafts/{id}',
    tags: ['admin'],
    summary: '存公告草稿',
    description: '没有就新建，有就整份换掉。允许没写完；发布时用同一个 ID。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { params: IdParamsSchema, body: { required: true, content: { 'application/json': { schema: SaveAnnouncementDraftSchema } } } },
    responses: {
      200: { description: '已存好', content: { 'application/json': { schema: AnnouncementDraftSchema } } },
      400: jsonError('参数校验失败'),
      409: jsonError('已经发布过、用户改过 agent 不能再改，或草稿太多，code 为 ANNOUNCEMENT_DRAFT_CONFLICT'),
      ...authErrors,
    },
  }),
  async (c) => c.json(await saveDraft(c.req.valid('param').id.toLowerCase(), c.req.valid('json'), c.get('userId')), 200),
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/drafts/{id}/delete',
    tags: ['admin'],
    summary: '删公告草稿',
    description: '发布成功后也调它。没有这份时也返回 204，可重复调用。',
    middleware: [requireAuth, requireAdmin] as const,
    security: [{ Bearer: [] }],
    request: { params: IdParamsSchema },
    responses: { 204: { description: '已删' }, ...authErrors },
  }),
  async (c) => {
    await deleteDraft(c.req.valid('param').id);
    return c.body(null, 204);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/media',
    tags: ['admin'],
    summary: '传公告的视频或静态图',
    description: MEDIA_DESCRIPTION,
    middleware: [requireAuth, requireAdmin, mediaBodyLimit] as const,
    security: [{ Bearer: [] }],
    request: { query: z.object({ product: ProductQuerySchema }) },
    responses: { ...mediaResponses, ...authErrors },
  }),
  async (c) => c.json(await storeRequestMedia(c, c.req.valid('query').product), 200),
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
        content: { 'application/json': { schema: ResolveUsersResultSchema } },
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
              .object({
                announcement: AdminAnnouncementSchema,
                items: z.array(AnnouncementReceiptSchema),
                nextBefore: NextBeforeSchema,
              })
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
