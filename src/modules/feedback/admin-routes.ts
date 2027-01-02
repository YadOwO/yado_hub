/**
 * 意见反馈的管理端路由，由 modules/admin 挂在 /v1/admin/feedback 下。
 *
 * 每个路由都在 middleware 字段依次挂 requireAuth 与 requireAdmin。
 */
import { createRoute } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';

import { requireAdmin } from '../../middleware/admin.js';
import { requireAuth } from '../../middleware/auth.js';
import { payloadTooLarge } from '../../shared/errors.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import { PageQuerySchema } from '../../shared/pagination.js';
import { displayContent, toAdminConversationDTO, toAdminMessageDTO, toPreview, toTicketDTO } from './dto.js';
import { imageResponse } from './image-response.js';
import { readImage } from './images.js';
import {
  AdminConversationSchema,
  AdminImageUploadParamsSchema,
  AdminMessageListSchema,
  AdminMessageSchema,
  AdminTicketListQuerySchema,
  AdminTicketListSchema,
  FeedbackTicketSchema,
  IdParamsSchema,
  IMAGE_CONTENT_TYPE,
  IMAGE_MAX_BYTES,
  ImageBytesSchema,
  OpenAdminConversationSchema,
  SendAdminMessageSchema,
  UpdateTicketStatusSchema,
} from './schemas.js';
import {
  getAdminConversation,
  listAdminMessages,
  listAdminTickets,
  openAdminConversation,
  sendAdminMessage,
  storeAdminImage,
  updateTicketStatus,
} from './service.js';

/** 意见反馈管理端子应用 */
const app = createApp();

/** 反馈单列表的 OpenAPI 契约 */
const listTicketsRoute = createRoute({
  method: 'get',
  path: '/tickets',
  tags: ['admin'],
  summary: '反馈单列表',
  description: '全部产品的反馈单，可按状态、产品筛选，按最新消息倒序分页。',
  middleware: [requireAuth, requireAdmin] as const,
  security: [{ Bearer: [] }],
  request: { query: AdminTicketListQuerySchema },
  responses: {
    200: { description: '反馈单列表', content: { 'application/json': { schema: AdminTicketListSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    403: jsonError('不是管理员'),
  },
});

/** 主动发起对话的 OpenAPI 契约 */
const openConversationRoute = createRoute({
  method: 'post',
  path: '/conversations',
  tags: ['admin'],
  summary: '主动发起对话',
  description:
    '打开某个用户在某个产品下的对话，已有就返回已有的，没有就建一个空的；之后用「回复」发消息。' +
    '没发消息之前用户看不到任何变化。这里不核对用户是否存在，调用前先用 /v1/admin/announcements/resolve-users 查到 ID。',
  middleware: [requireAuth, requireAdmin] as const,
  security: [{ Bearer: [] }],
  request: {
    body: { required: true, content: { 'application/json': { schema: OpenAdminConversationSchema } } },
  },
  responses: {
    200: { description: '对话详情', content: { 'application/json': { schema: AdminConversationSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    403: jsonError('不是管理员，或用户已注销'),
  },
});

/** 对话详情的 OpenAPI 契约 */
const getConversationRoute = createRoute({
  method: 'get',
  path: '/conversations/{id}',
  tags: ['admin'],
  summary: '对话详情',
  description: '对话所属产品、用户与全部反馈单（从旧到新），详情页据此在消息间画分隔线。',
  middleware: [requireAuth, requireAdmin] as const,
  security: [{ Bearer: [] }],
  request: { params: IdParamsSchema },
  responses: {
    200: { description: '对话详情', content: { 'application/json': { schema: AdminConversationSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    403: jsonError('不是管理员'),
    404: jsonError('对话不存在'),
  },
});

/** 对话消息的 OpenAPI 契约 */
const listMessagesRoute = createRoute({
  method: 'get',
  path: '/conversations/{id}/messages',
  tags: ['admin'],
  summary: '对话消息',
  description: '按序号倒序分页返回对话消息，带所属反馈单与用户设备信息。',
  middleware: [requireAuth, requireAdmin] as const,
  security: [{ Bearer: [] }],
  request: { params: IdParamsSchema, query: PageQuerySchema },
  responses: {
    200: { description: '消息列表', content: { 'application/json': { schema: AdminMessageListSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    403: jsonError('不是管理员'),
    404: jsonError('对话不存在'),
  },
});

/** 回复的 OpenAPI 契约 */
const sendMessageRoute = createRoute({
  method: 'post',
  path: '/conversations/{id}/messages',
  tags: ['admin'],
  summary: '回复',
  description:
    '归入对话最新一条反馈单，不改变其状态；主动发起的对话还没有反馈单时新开一条，算已处理。同一 id 重发时返回已有消息。' +
    '图片先逐张上传，这里只带 ID；带了图片时正文可以为空。',
  middleware: [requireAuth, requireAdmin] as const,
  security: [{ Bearer: [] }],
  request: {
    params: IdParamsSchema,
    body: { required: true, content: { 'application/json': { schema: SendAdminMessageSchema } } },
  },
  responses: {
    200: {
      description: '已保存的消息',
      content: { 'application/json': { schema: AdminMessageSchema } },
    },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    403: jsonError('不是管理员'),
    404: jsonError('对话不存在'),
    409: jsonError('MESSAGE_ID_CONFLICT 消息 ID 已被使用，需换一个新 ID；FEEDBACK_IMAGE_MISSING 图片需要重新上传后再发'),
  },
});

/** 传回复图片的 OpenAPI 契约 */
const uploadImageRoute = createRoute({
  method: 'post',
  path: '/conversations/{id}/images/{imageId}',
  tags: ['admin'],
  summary: '上传回复图片',
  description:
    '请求体是 JPEG 原始字节，1 B～1 MiB，管理端先压缩再传。传完再回复，在 imageIds 里带上这个 ID；' +
    '传了超过一天没发出去会被清理。同一 imageId 重传直接算成功。',
  middleware: [
    requireAuth,
    requireAdmin,
    bodyLimit({
      maxSize: IMAGE_MAX_BYTES,
      onError: () => {
        throw payloadTooLarge('图片不能超过 1 MiB');
      },
    }),
  ] as const,
  security: [{ Bearer: [] }],
  request: {
    params: AdminImageUploadParamsSchema,
    body: { required: true, content: { [IMAGE_CONTENT_TYPE]: { schema: ImageBytesSchema } } },
  },
  responses: {
    204: { description: '已存好' },
    400: jsonError('参数不对、文件为空或不是完整的 JPEG'),
    401: jsonError('未通过身份校验'),
    403: jsonError('不是管理员，或用户已注销'),
    404: jsonError('对话不存在'),
    409: jsonError('图片 ID 已被使用，需换一个新 ID'),
    413: jsonError('超过 1 MiB'),
  },
});

/** 读取图片的 OpenAPI 契约 */
const readImageRoute = createRoute({
  method: 'get',
  path: '/images/{id}',
  tags: ['admin'],
  summary: '读取反馈图片',
  description: '用户随反馈发来的、管理员回复里的图片，返回 JPEG 原始字节。',
  middleware: [requireAuth, requireAdmin] as const,
  security: [{ Bearer: [] }],
  request: { params: IdParamsSchema },
  responses: {
    200: { description: 'JPEG 图片', content: { [IMAGE_CONTENT_TYPE]: { schema: ImageBytesSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    403: jsonError('不是管理员'),
    404: jsonError('图片不存在，或过了保存期'),
  },
});

/** 改状态的 OpenAPI 契约 */
const updateStatusRoute = createRoute({
  method: 'post',
  path: '/tickets/{id}/status',
  tags: ['admin'],
  summary: '修改反馈单状态',
  description: '标记已处理，或把对话最新一条反馈单改回待处理；旧反馈单不能改回待处理。',
  middleware: [requireAuth, requireAdmin] as const,
  security: [{ Bearer: [] }],
  request: {
    params: IdParamsSchema,
    body: { required: true, content: { 'application/json': { schema: UpdateTicketStatusSchema } } },
  },
  responses: {
    200: { description: '修改后的反馈单', content: { 'application/json': { schema: FeedbackTicketSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    403: jsonError('不是管理员'),
    404: jsonError('反馈单不存在'),
    409: jsonError('只能把最新一条反馈单改回待处理'),
  },
});

app.openapi(listTicketsRoute, async (c) => {
  const page = await listAdminTickets(c.req.valid('query'));
  return c.json(
    {
      tickets: page.items.map((item) => ({
        ...toTicketDTO(item.ticket),
        conversationId: item.ticket.conversationId,
        product: item.product,
        userId: item.userId,
        lastMessage:
          item.lastMessage === null
            ? null
            : {
                sender: item.lastMessage.sender,
                content: toPreview(displayContent(item.lastMessage.content)),
                createdAt: item.lastMessage.createdAt.toISOString(),
              },
      })),
      nextBefore: page.nextBefore,
    },
    200,
  );
});

app.openapi(openConversationRoute, async (c) => {
  const { product, userId } = c.req.valid('json');
  return c.json(toAdminConversationDTO(await openAdminConversation(product, userId)), 200);
});

app.openapi(getConversationRoute, async (c) => {
  const { id } = c.req.valid('param');
  return c.json(toAdminConversationDTO(await getAdminConversation(id)), 200);
});

app.openapi(listMessagesRoute, async (c) => {
  const { id } = c.req.valid('param');
  const { before, limit } = c.req.valid('query');
  const page = await listAdminMessages(id, before, limit);
  return c.json({ messages: page.items.map(toAdminMessageDTO), nextBefore: page.nextBefore }, 200);
});

app.openapi(sendMessageRoute, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const message = await sendAdminMessage(id, {
    id: body.id,
    content: body.content,
    clientInfo: null,
    diagnostics: null,
    imageIds: body.imageIds ?? [],
  });
  return c.json(toAdminMessageDTO(message), 200);
});

app.openapi(uploadImageRoute, async (c) => {
  const { id, imageId } = c.req.valid('param');
  await storeAdminImage(id, imageId, new Uint8Array(await c.req.arrayBuffer()));
  return c.body(null, 204);
});

app.openapi(readImageRoute, async (c) => {
  const { id } = c.req.valid('param');
  return imageResponse(await readImage(id, null));
});

app.openapi(updateStatusRoute, async (c) => {
  const { id } = c.req.valid('param');
  const { status } = c.req.valid('json');
  const ticket = await updateTicketStatus(id, status);
  return c.json(toTicketDTO(ticket), 200);
});

export default app;
