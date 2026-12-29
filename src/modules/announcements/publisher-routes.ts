/**
 * agent 代发公告的接口，挂在 /v1/announcement-publisher 下，每条都挂 requireAnnouncementPublisher（机器凭证，不是 Logto 登录）。
 *
 * 用户不想自己开管理端时，由 Mac 上的 agent 代发，或写成草稿让用户在管理端发（命令行见 tools/announce）。权限只有存草稿、发、停用、看总数：
 * 不返回任何用户 ID，也不能点名发给别的用户；礼物有上限，发给所有人每天有额度。不要往这里加会返回用户资料的接口。
 */
import { createRoute, z } from '@hono/zod-openapi';

import { env } from '../../config/env.js';
import { PRODUCT_CODES } from '../../config/products.js';
import { requireAnnouncementPublisher } from '../../middleware/machine.js';
import { serviceNotConfigured } from '../../shared/errors.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import { NextBeforeSchema, PageQuerySchema } from '../../shared/pagination.js';
import { agentAuthor } from './author.js';
import { deleteDraft, listDrafts, saveDraft } from './drafts.js';
import { MEDIA_DESCRIPTION, mediaBodyLimit, mediaResponses, storeRequestMedia } from './media-request.js';
import {
  AdminAnnouncementSchema,
  AnnouncementDraftListSchema,
  AnnouncementDraftSchema,
  AnnouncementParamsSchema,
  PublisherAnnouncementSchema,
  PublisherSaveAnnouncementDraftSchema,
} from './schemas.js';
import { getAdminAnnouncement, listAdminAnnouncements, publishAnnouncement, stopAnnouncement } from './service.js';

/** 代发公告子应用 */
const app = createApp();

/** 每条路由都可能返回的鉴权错误 */
const authErrors = { 401: jsonError('代发凭证不对') };

/** 路径里只有公告 ID */
const IdParamsSchema = AnnouncementParamsSchema.pick({ id: true });

/** 查询参数里的产品代号 */
const ProductQuerySchema = z.enum(PRODUCT_CODES).openapi({ param: { name: 'product', in: 'query' }, description: '产品代号' });

/** 返回一条公告的响应 */
const announcementResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: AdminAnnouncementSchema } },
});

app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['announcement-publisher'],
    summary: '公告列表',
    middleware: [requireAnnouncementPublisher] as const,
    security: [{ Bearer: [] }],
    request: { query: PageQuerySchema.extend({ product: ProductQuerySchema }) },
    responses: {
      200: {
        description: '新的在前，只有总数，没有用户名单',
        content: {
          'application/json': { schema: z.object({ items: z.array(AdminAnnouncementSchema), nextBefore: NextBeforeSchema }) },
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
    tags: ['announcement-publisher'],
    summary: '代发公告',
    description: '立即生效，发布后不能改。isTrial 为 true 时只发给用户自己的试发账号（ANNOUNCEMENT_TRIAL_USER_IDS，没配时是管理员）；false 时要带上试发那条的 trialId。同一 ID 重发返回原来那条。',
    middleware: [requireAnnouncementPublisher] as const,
    security: [{ Bearer: [] }],
    request: { body: { required: true, content: { 'application/json': { schema: PublisherAnnouncementSchema } } } },
    responses: {
      200: announcementResponse('已发布'),
      400: jsonError('内容不完整、礼物超过代发的上限、结束时间已过，或视频图片没传到这台服务器'),
      409: jsonError('没试发过或试发后改了内容，code 为 ANNOUNCEMENT_TRIAL_REQUIRED；同一最低版本已有一条生效中的新功能，code 为 ANNOUNCEMENT_FEATURE_EXISTS'),
      429: jsonError('24 小时内代发给所有人的条数用完了'),
      503: jsonError('没配试发账号，也没配管理员'),
      ...authErrors,
    },
  }),
  async (c) => {
    const input = c.req.valid('json');
    const { isTrial } = input;
    // 名单为空时不能往下走：recipients 传 null 会变成发给所有人
    if (isTrial && env.announcementTrialUserIds.length === 0) {
      throw serviceNotConfigured('没配试发账号，也没配管理员，不能试发');
    }
    const recipients = isTrial ? env.announcementTrialUserIds : null;
    const announcement = await publishAnnouncement({ ...input, recipients }, agentAuthor(c.get('machineId')));
    if (!isTrial) {
      // 先存过草稿、后来改成直接代发的：发出去了草稿就没用了
      await deleteDraft(announcement.id);
    }
    return c.json(announcement, 200);
  },
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/drafts',
    tags: ['announcement-publisher'],
    summary: '公告草稿',
    description: '最近改的在前，不分页。草稿只存在美国 hub（dev 存在 dev hub）。',
    middleware: [requireAnnouncementPublisher] as const,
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
    tags: ['announcement-publisher'],
    summary: '存公告草稿',
    description: '没有就新建，有就整份换掉。允许没写完；发布时用同一个 ID。',
    middleware: [requireAnnouncementPublisher] as const,
    security: [{ Bearer: [] }],
    request: { params: IdParamsSchema, body: { required: true, content: { 'application/json': { schema: PublisherSaveAnnouncementDraftSchema } } } },
    responses: {
      200: { description: '已存好', content: { 'application/json': { schema: AnnouncementDraftSchema } } },
      400: jsonError('参数校验失败'),
      409: jsonError('已经发布过、用户改过而 seenUpdatedAt 对不上，或草稿太多，code 为 ANNOUNCEMENT_DRAFT_CONFLICT'),
      ...authErrors,
    },
  }),
  async (c) => {
    const { seenUpdatedAt, ...content } = c.req.valid('json');
    return c.json(await saveDraft(c.req.valid('param').id.toLowerCase(), content, agentAuthor(c.get('machineId')), seenUpdatedAt), 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/media',
    tags: ['announcement-publisher'],
    summary: '传公告的视频或静态图',
    description: MEDIA_DESCRIPTION,
    middleware: [requireAnnouncementPublisher, mediaBodyLimit] as const,
    security: [{ Bearer: [] }],
    request: { query: z.object({ product: ProductQuerySchema }) },
    responses: { ...mediaResponses, ...authErrors },
  }),
  async (c) => c.json(await storeRequestMedia(c, c.req.valid('query').product), 200),
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}',
    tags: ['announcement-publisher'],
    summary: '一条公告和它的总数',
    middleware: [requireAnnouncementPublisher] as const,
    security: [{ Bearer: [] }],
    request: { params: IdParamsSchema },
    responses: { 200: announcementResponse('公告'), 404: jsonError('没有这条公告'), ...authErrors },
  }),
  async (c) => c.json(await getAdminAnnouncement(c.req.valid('param').id), 200),
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/stop',
    tags: ['announcement-publisher'],
    summary: '停用公告',
    description: '管理员发的也能停。马上不再弹，礼物不能再领。可重复调用，不能恢复。',
    middleware: [requireAnnouncementPublisher] as const,
    security: [{ Bearer: [] }],
    request: { params: IdParamsSchema },
    responses: { 200: announcementResponse('已停用'), 404: jsonError('没有这条公告'), ...authErrors },
  }),
  async (c) => c.json(await stopAnnouncement(c.req.valid('param').id, agentAuthor(c.get('machineId'))), 200),
);

export default app;
