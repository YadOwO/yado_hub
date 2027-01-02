/**
 * 意见反馈接口的 Zod 契约，用户端与管理端共用。
 *
 * 消息序号（seq）是整数游标，不是金额，因此用 JSON number 表示。
 */
import { z } from '@hono/zod-openapi';

import { PRODUCT_CODES } from '../../config/products.js';
import { FEEDBACK_DIAGNOSTIC_KINDS, FEEDBACK_SENDERS, FEEDBACK_TICKET_STATUSES } from '../../db/schema.js';
import { NextBeforeSchema, PageQuerySchema } from '../../shared/pagination.js';

/** 单条消息正文的最大长度 */
export const MESSAGE_MAX_LENGTH = 1000;

/** 管理端列表里最后一条消息摘要的最大长度 */
export const MESSAGE_PREVIEW_LENGTH = 100;

/** 一条消息最多附带的诊断份数 */
export const DIAGNOSTICS_MAX_COUNT = 5;

/** callStackTree 文本的最大长度（UTF-16 长度，超长由 App 截断） */
export const CALL_STACK_TREE_MAX_LENGTH = 128_000;

/** 一条消息最多带几张图片 */
export const IMAGES_MAX_COUNT = 4;

/** 单张图片的上限：1 MiB。App 上传前会压缩，正常的截图远小于它 */
export const IMAGE_MAX_BYTES = 1_048_576;

/** 图片只接受 JPEG，App 上传前统一转成 JPEG */
export const IMAGE_CONTENT_TYPE = 'image/jpeg';

/** 产品代号 */
const ProductSchema = z.enum(PRODUCT_CODES).openapi({ description: '产品代号', example: 'yadoa' });

/** 已存入数据库的产品代号；管理端原样输出，以后下线的产品也能显示 */
const StoredProductSchema = z.string().openapi({ description: '产品代号', example: 'yadoa' });

/** 反馈单状态 */
const TicketStatusSchema = z.enum(FEEDBACK_TICKET_STATUSES).openapi({
  description: 'pending 待处理，resolved 已处理',
  example: 'pending',
});

/** 消息发送方 */
const SenderSchema = z.enum(FEEDBACK_SENDERS).openapi({ description: 'user 用户，admin 管理员', example: 'user' });

/** 消息序号：自增整数，越新越大 */
const SeqSchema = z.number().int().positive().openapi({ description: '消息序号，越新越大', example: 42 });

/** 用户端路径参数：产品代号 */
export const ProductParamsSchema = z.object({
  product: ProductSchema.openapi({ param: { name: 'product', in: 'path' } }),
});

/** 管理端路径参数：对话、反馈单或图片 ID */
export const IdParamsSchema = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' }, description: '对话、反馈单或图片 ID' }),
});

/** 客户端生成的图片 ID；统一转成小写，和库里读出来的一致 */
const ImageIdSchema = z.uuid().toLowerCase();

/** 管理端传图片的路径参数：对话 ID 与图片 ID */
export const AdminImageUploadParamsSchema = IdParamsSchema.extend({
  imageId: ImageIdSchema.openapi({ param: { name: 'imageId', in: 'path' }, description: '客户端生成的图片 ID，重传时沿用' }),
});

/** 用户端图片接口的路径参数 */
export const ImageParamsSchema = ProductParamsSchema.extend({
  id: ImageIdSchema.openapi({ param: { name: 'id', in: 'path' }, description: '客户端生成的图片 ID，重传时沿用' }),
});

/** 图片的字节，只用于生成文档，上传时 hub 自己读字节并校验 */
export const ImageBytesSchema = z.string().openapi({ type: 'string', format: 'binary', description: 'JPEG 图片，1 B～1 MiB' });

/** 消息里的一张图片；字节另外经图片接口取，不返回地址 */
export const FeedbackImageSchema = z
  .object({
    id: z.uuid(),
    width: z.number().int().positive().openapi({ description: '像素宽', example: 1080 }),
    height: z.number().int().positive().openapi({ description: '像素高', example: 2346 }),
    isExpired: z.boolean().openapi({ description: '过了保存期、图片已删除' }),
  })
  .openapi('FeedbackImage');

/** 用户发消息时附带的设备信息 */
export const FeedbackClientInfoSchema = z
  .object({
    appVersion: z.string().trim().min(1).max(32).openapi({ description: 'App 版本与构建号', example: '1.0.0 (12)' }),
    osVersion: z.string().trim().min(1).max(32).openapi({ description: '系统版本', example: 'iOS 27.1' }),
    deviceModel: z.string().trim().min(1).max(64).openapi({ description: '机型标识', example: 'iPhone18,1' }),
    locale: z.string().trim().min(1).max(32).openapi({ description: 'App 当前语言', example: 'zh-Hans' }),
  })
  .openapi('FeedbackClientInfo');

/** 用户勾选后附带的一份 MetricKit 诊断 */
export const FeedbackDiagnosticSchema = z
  .object({
    kind: z.enum(FEEDBACK_DIAGNOSTIC_KINDS).openapi({
      description: 'crash 崩溃，hang 卡顿，diskWrite 磁盘写入异常',
      example: 'crash',
    }),
    timestamp: z.iso.datetime().openapi({
      description: '诊断时间，ISO 8601 UTC，以 Z 结尾',
      example: '2026-11-09T02:32:00Z',
    }),
    osVersion: z.string().trim().min(1).max(64).openapi({ description: '系统版本', example: 'iOS 27.1' }),
    appVersion: z.string().trim().min(1).max(64).openapi({ description: 'App 版本', example: '1.0.0' }),
    buildVersion: z.string().trim().min(1).max(64).openapi({ description: '构建号', example: '12' }),
    callStackTree: z.string().min(1).max(CALL_STACK_TREE_MAX_LENGTH).openapi({
      description: `MetricKit callStackTree 的 JSON 文本，1–${CALL_STACK_TREE_MAX_LENGTH} 字，超长由 App 截断`,
      example: '{"callStacks":[]}',
    }),
  })
  .openapi('FeedbackDiagnostic');

/** 消息正文：带了图片时可以为空，用户和管理员发消息共用 */
const ContentSchema = z.string().trim().max(MESSAGE_MAX_LENGTH).openapi({
  description: `纯文本正文，去掉首尾空白后最多 ${MESSAGE_MAX_LENGTH} 字；带了图片时可以为空，否则至少 1 字`,
  example: '记账页点保存没反应',
});

/** 随消息发出的图片 ID，用户和管理员发消息共用 */
const ImageIdsSchema = z
  .array(ImageIdSchema)
  .max(IMAGES_MAX_COUNT)
  .refine((ids) => new Set(ids).size === ids.length, '图片不能重复')
  .optional()
  .openapi({ description: `先经图片接口传好的图片 ID，按显示顺序，最多 ${IMAGES_MAX_COUNT} 张；没有图片时不传` });

/** 正文和图片是否至少有一样 */
function hasContentOrImages(body: { content: string; imageIds?: string[] | undefined }): boolean {
  return body.content !== '' || (body.imageIds?.length ?? 0) > 0;
}

/** 正文和图片都没有时的报错 */
const EMPTY_MESSAGE_ISSUE = { message: '正文和图片至少要有一样', path: ['content'] };

/** 客户端生成的消息 ID */
const ClientMessageIdSchema = z.uuid().openapi({
  description: '客户端生成的消息 ID；网络重发时沿用同一个，服务端据此去重。服务端统一存为小写',
});

/** 用户发消息的请求体 */
export const SendUserMessageSchema = z
  .object({
    id: ClientMessageIdSchema,
    content: ContentSchema,
    clientInfo: FeedbackClientInfoSchema,
    diagnostics: z
      .array(FeedbackDiagnosticSchema)
      .max(DIAGNOSTICS_MAX_COUNT)
      .optional()
      .openapi({ description: `用户勾选后附带的最近诊断，最多 ${DIAGNOSTICS_MAX_COUNT} 份；不附带时不传` }),
    imageIds: ImageIdsSchema,
  })
  .refine(hasContentOrImages, EMPTY_MESSAGE_ISSUE)
  .openapi('SendFeedbackMessage');

/** 管理员回复的请求体 */
export const SendAdminMessageSchema = z
  .object({
    id: ClientMessageIdSchema,
    content: ContentSchema,
    imageIds: ImageIdsSchema,
  })
  .refine(hasContentOrImages, EMPTY_MESSAGE_ISSUE)
  .openapi('SendAdminFeedbackMessage');

/** 用户端看到的一条消息 */
export const FeedbackMessageSchema = z
  .object({
    id: z.uuid(),
    seq: SeqSchema,
    sender: SenderSchema,
    content: z.string().openapi({ description: '正文；只发了图片时是给旧版 App 看的「[图片]」' }),
    hasText: z.boolean().openapi({ description: 'false 表示只发了图片，新版 App 不显示 content' }),
    images: z.array(FeedbackImageSchema).openapi({ description: '图片，按发送时的顺序；没有时是空数组' }),
    createdAt: z.iso.datetime().openapi({ example: '2026-10-29T02:32:00.000Z' }),
  })
  .openapi('FeedbackMessage');

/** 用户端消息列表，按序号倒序 */
export const FeedbackMessageListSchema = z
  .object({
    messages: z.array(FeedbackMessageSchema),
    nextBefore: NextBeforeSchema,
  })
  .openapi('FeedbackMessageList');

/** 标记已读的请求体 */
export const MarkReadSchema = z
  .object({
    seq: z.number().int().nonnegative().openapi({
      description: '已看到的最新消息序号；服务端只前进不后退，超过实际最新序号时按最新序号算',
      example: 42,
    }),
  })
  .openapi('FeedbackMarkRead');

/** 用户未读数 */
export const UnreadCountSchema = z
  .object({
    unreadCount: z.number().int().nonnegative().openapi({ description: '未读的管理员消息条数', example: 1 }),
  })
  .openapi('FeedbackUnreadCount');

/** 反馈单 */
export const FeedbackTicketSchema = z
  .object({
    id: z.uuid(),
    status: TicketStatusSchema,
    createdAt: z.iso.datetime().openapi({ description: '开单时间' }),
    resolvedAt: z.iso.datetime().nullable().openapi({ description: '最近一次标记已处理的时间；待处理时为 null' }),
    lastMessageAt: z.iso.datetime().openapi({ description: '本单最新一条消息的时间' }),
  })
  .openapi('FeedbackTicket');

/** 管理端反馈单列表的查询参数 */
export const AdminTicketListQuerySchema = PageQuerySchema.extend({
  status: TicketStatusSchema.optional().openapi({ description: '按状态筛选；不传表示全部' }),
  product: ProductSchema.optional().openapi({ description: '按产品筛选；不传表示全部' }),
});

/** 管理端反馈单列表的筛选与分页条件 */
export type AdminTicketListQuery = z.infer<typeof AdminTicketListQuerySchema>;

/** 管理端反馈单列表中的一项 */
const AdminTicketListItemSchema = FeedbackTicketSchema.extend({
  conversationId: z.uuid(),
  product: StoredProductSchema,
  userId: z.string().openapi({ description: 'Logto 用户 ID' }),
  lastMessage: z
    .object({
      sender: SenderSchema,
      content: z.string().openapi({ description: `正文摘要，最多 ${MESSAGE_PREVIEW_LENGTH} 字` }),
      createdAt: z.iso.datetime(),
    })
    .nullable(),
}).openapi('AdminFeedbackTicketListItem');

/** 管理端反馈单列表，按最新消息倒序 */
export const AdminTicketListSchema = z
  .object({
    tickets: z.array(AdminTicketListItemSchema),
    nextBefore: NextBeforeSchema,
  })
  .openapi('AdminFeedbackTicketList');

/** 管理端对话详情 */
export const AdminConversationSchema = z
  .object({
    id: z.uuid(),
    product: StoredProductSchema,
    userId: z.string().openapi({ description: 'Logto 用户 ID' }),
    userReadSeq: z.number().int().nonnegative().openapi({
      description: '用户已读到的消息序号：管理员消息的 seq 不大于它就是已读，还没读过是 0',
      example: 42,
    }),
    createdAt: z.iso.datetime(),
    tickets: z.array(FeedbackTicketSchema).openapi({ description: '全部反馈单，从旧到新；刚打开、还没发消息的对话是空数组' }),
  })
  .openapi('AdminFeedbackConversation');

/** 管理员主动发起对话的请求体 */
export const OpenAdminConversationSchema = z
  .object({
    product: ProductSchema,
    userId: z.string().trim().min(1).max(128).openapi({
      description: 'Logto 用户 ID；只认 ID，邮箱和用户名先用 /v1/admin/announcements/resolve-users 换成 ID',
    }),
  })
  .openapi('OpenAdminFeedbackConversation');

/** 管理端看到的一条消息 */
export const AdminMessageSchema = FeedbackMessageSchema.extend({
  ticketId: z.uuid().openapi({ description: '所属反馈单，用于在对话中画分隔线' }),
  clientInfo: FeedbackClientInfoSchema.nullable().openapi({ description: '用户消息附带的设备信息；管理员消息为 null' }),
  diagnostics: z.array(FeedbackDiagnosticSchema).nullable().openapi({ description: '用户附带的诊断；没有时为 null' }),
  readAt: z.iso.datetime().nullable().openapi({
    description: '用户第一次读到这条管理员消息的时间；用户消息、还没读的、2027-01 记时间之前读过的为 null，读没读过看对话的 userReadSeq',
  }),
}).openapi('AdminFeedbackMessage');

/** 管理端消息列表，按序号倒序 */
export const AdminMessageListSchema = z
  .object({
    messages: z.array(AdminMessageSchema),
    nextBefore: NextBeforeSchema,
  })
  .openapi('AdminFeedbackMessageList');

/** 修改反馈单状态的请求体 */
export const UpdateTicketStatusSchema = z
  .object({
    status: TicketStatusSchema,
  })
  .openapi('UpdateFeedbackTicketStatus');
