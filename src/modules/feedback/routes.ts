/**
 * 意见反馈的用户端路由，挂在 /v1/feedback 下。
 *
 * 必须登录；只能读写当前用户自己在 {product} 下的对话。发消息额外挂限流。
 */
import { createRoute } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';

import { requireAuth } from '../../middleware/auth.js';
import { feedbackImageRateLimit, feedbackMessageRateLimit } from '../../middleware/rate-limit.js';
import { payloadTooLarge } from '../../shared/errors.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import { PageQuerySchema } from '../../shared/pagination.js';
import { toUserMessageDTO } from './dto.js';
import { imageResponse } from './image-response.js';
import { readImage, storeImage } from './images.js';
import {
  FeedbackMessageListSchema,
  FeedbackMessageSchema,
  IMAGE_CONTENT_TYPE,
  IMAGE_MAX_BYTES,
  ImageBytesSchema,
  ImageParamsSchema,
  MarkReadSchema,
  ProductParamsSchema,
  SendUserMessageSchema,
  UnreadCountSchema,
} from './schemas.js';
import { countUserUnread, listUserMessages, markUserRead, sendUserMessage } from './service.js';

/** 发消息请求体上限：2 MB，诊断的 callStackTree 可能较大 */
const SEND_MESSAGE_BODY_MAX_BYTES = 2 * 1024 * 1024;

/** 意见反馈用户端子应用 */
const app = createApp();

/** 拉消息的 OpenAPI 契约 */
const listMessagesRoute = createRoute({
  method: 'get',
  path: '/{product}/messages',
  tags: ['feedback'],
  summary: '拉取反馈消息',
  description: '按序号倒序分页返回当前用户在该产品下的对话消息；还没发过消息时返回空列表。',
  middleware: [requireAuth] as const,
  security: [{ Bearer: [] }],
  request: { params: ProductParamsSchema, query: PageQuerySchema },
  responses: {
    200: { description: '消息列表', content: { 'application/json': { schema: FeedbackMessageListSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
  },
});

/** 发消息的 OpenAPI 契约 */
const sendMessageRoute = createRoute({
  method: 'post',
  path: '/{product}/messages',
  tags: ['feedback'],
  summary: '发送反馈消息',
  description:
    '第一次发送时创建对话。同一 id 重发时返回已有消息，不重复写入。' +
    '消息归入对话最新一条待处理的反馈单，没有时新开一条。' +
    '图片先逐张经图片接口上传，这里只带 ID；带了图片时正文可以为空。' +
    '注销账号后的请求返回 401；发消息与注销同时发生、注销先完成时返回 403 ACCOUNT_DELETED。',
  middleware: [
    requireAuth,
    feedbackMessageRateLimit,
    bodyLimit({
      maxSize: SEND_MESSAGE_BODY_MAX_BYTES,
      onError: () => {
        throw payloadTooLarge();
      },
    }),
  ] as const,
  security: [{ Bearer: [] }],
  request: {
    params: ProductParamsSchema,
    body: { required: true, content: { 'application/json': { schema: SendUserMessageSchema } } },
  },
  responses: {
    200: { description: '已保存的消息', content: { 'application/json': { schema: FeedbackMessageSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    403: jsonError('账号已注销，不再接受反馈'),
    413: jsonError('请求体过大'),
    409: jsonError('MESSAGE_ID_CONFLICT 消息 ID 已被使用，需换一个新 ID；FEEDBACK_IMAGE_MISSING 图片需要重新上传后再发'),
    429: jsonError('发送过于频繁，details.rule 为 per_minute 或 per_day'),
  },
});

/** 上传图片的 OpenAPI 契约 */
const uploadImageRoute = createRoute({
  method: 'put',
  path: '/{product}/images/{id}',
  tags: ['feedback'],
  summary: '上传反馈图片',
  description:
    '请求体是 JPEG 原始字节，1 B～1 MiB，App 先压缩再传。传完再发消息，在 imageIds 里带上这个 ID；' +
    '传了超过一天没发出去会被清理。同一 id 重传直接算成功。',
  middleware: [
    requireAuth,
    feedbackImageRateLimit,
    bodyLimit({
      maxSize: IMAGE_MAX_BYTES,
      onError: () => {
        throw payloadTooLarge('图片不能超过 1 MiB');
      },
    }),
  ] as const,
  security: [{ Bearer: [] }],
  request: {
    params: ImageParamsSchema,
    body: { required: true, content: { [IMAGE_CONTENT_TYPE]: { schema: ImageBytesSchema } } },
  },
  responses: {
    204: { description: '已存好' },
    400: jsonError('参数不对、文件为空或不是完整的 JPEG'),
    401: jsonError('未通过身份校验'),
    403: jsonError('账号已注销，不再接受反馈'),
    409: jsonError('图片 ID 已被使用，需换一个新 ID'),
    413: jsonError('超过 1 MiB'),
    429: jsonError('上传过于频繁，details.rule 为 per_minute 或 per_day'),
  },
});

/** 读取图片的 OpenAPI 契约 */
const readImageRoute = createRoute({
  method: 'get',
  path: '/{product}/images/{id}',
  tags: ['feedback'],
  summary: '读取反馈图片',
  description: '只能读自己发的图片，返回 JPEG 原始字节。',
  middleware: [requireAuth] as const,
  security: [{ Bearer: [] }],
  request: { params: ImageParamsSchema },
  responses: {
    200: { description: 'JPEG 图片', content: { [IMAGE_CONTENT_TYPE]: { schema: ImageBytesSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
    404: jsonError('图片不存在、不是本人的，或过了保存期'),
  },
});

/** 标记已读的 OpenAPI 契约 */
const markReadRoute = createRoute({
  method: 'post',
  path: '/{product}/read',
  tags: ['feedback'],
  summary: '标记已读',
  description: '把已读位置推进到 seq（只前进不后退），返回推进后的未读数。',
  middleware: [requireAuth] as const,
  security: [{ Bearer: [] }],
  request: {
    params: ProductParamsSchema,
    body: { required: true, content: { 'application/json': { schema: MarkReadSchema } } },
  },
  responses: {
    200: { description: '未读数', content: { 'application/json': { schema: UnreadCountSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
  },
});

/** 未读数的 OpenAPI 契约 */
const unreadRoute = createRoute({
  method: 'get',
  path: '/{product}/unread',
  tags: ['feedback'],
  summary: '未读数',
  description: '当前用户未读的管理员消息条数，用于入口红点。',
  middleware: [requireAuth] as const,
  security: [{ Bearer: [] }],
  request: { params: ProductParamsSchema },
  responses: {
    200: { description: '未读数', content: { 'application/json': { schema: UnreadCountSchema } } },
    400: jsonError('参数校验失败'),
    401: jsonError('未通过身份校验'),
  },
});

app.openapi(listMessagesRoute, async (c) => {
  const { product } = c.req.valid('param');
  const { before, limit } = c.req.valid('query');
  const page = await listUserMessages(product, c.get('userId'), before, limit);
  return c.json({ messages: page.items.map(toUserMessageDTO), nextBefore: page.nextBefore }, 200);
});

app.openapi(sendMessageRoute, async (c) => {
  const { product } = c.req.valid('param');
  const { id, content, clientInfo, diagnostics, imageIds } = c.req.valid('json');
  const message = await sendUserMessage(product, c.get('userId'), {
    id,
    content,
    clientInfo,
    // 空数组按没附带处理
    diagnostics: diagnostics !== undefined && diagnostics.length > 0 ? diagnostics : null,
    imageIds: imageIds ?? [],
  });
  return c.json(toUserMessageDTO(message), 200);
});

app.openapi(uploadImageRoute, async (c) => {
  const { product, id } = c.req.valid('param');
  await storeImage({ product, userId: c.get('userId') }, id, new Uint8Array(await c.req.arrayBuffer()));
  return c.body(null, 204);
});

app.openapi(readImageRoute, async (c) => {
  const { product, id } = c.req.valid('param');
  return imageResponse(await readImage(id, { product, userId: c.get('userId') }));
});

app.openapi(markReadRoute, async (c) => {
  const { product } = c.req.valid('param');
  const { seq } = c.req.valid('json');
  const unreadCount = await markUserRead(product, c.get('userId'), seq);
  return c.json({ unreadCount }, 200);
});

app.openapi(unreadRoute, async (c) => {
  const { product } = c.req.valid('param');
  const unreadCount = await countUserUnread(product, c.get('userId'));
  return c.json({ unreadCount }, 200);
});

export default app;
