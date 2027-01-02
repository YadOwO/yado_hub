/**
 * 把数据库行转换为对外响应结构：时刻统一转 ISO 8601，用户端不暴露反馈单、设备信息与诊断。
 */
import type { z } from '@hono/zod-openapi';

import type { FeedbackTicketRow } from '../../db/schema.js';
import type { IFeedbackImageInfo, IMessageWithImages } from './images.js';
import type { IAdminConversation } from './service.js';
import {
  MESSAGE_PREVIEW_LENGTH,
  type AdminConversationSchema,
  type AdminMessageSchema,
  type FeedbackMessageSchema,
  type FeedbackTicketSchema,
} from './schemas.js';

/** 用户端消息 */
type FeedbackMessageDTO = z.infer<typeof FeedbackMessageSchema>;

/** 管理端消息 */
type AdminMessageDTO = z.infer<typeof AdminMessageSchema>;

/** 管理端对话详情 */
type AdminConversationDTO = z.infer<typeof AdminConversationSchema>;

/** 反馈单 */
type FeedbackTicketDTO = z.infer<typeof FeedbackTicketSchema>;

/** 只发了图片的消息在 content 里写什么：旧版 App 和列表摘要不认识图片，至少看得出发了图 */
export const IMAGE_ONLY_CONTENT = '[图片]';

/** 对外的正文：没写字时换成占位 */
export function displayContent(content: string): string {
  return content === '' ? IMAGE_ONLY_CONTENT : content;
}

/** 消息里的一张图片 */
function toImageDTO(image: IFeedbackImageInfo): FeedbackMessageDTO['images'][number] {
  return { id: image.id, width: image.width, height: image.height, isExpired: image.isExpired };
}

/** 用户端看到的消息：不含所属反馈单与设备信息 */
export function toUserMessageDTO(row: IMessageWithImages): FeedbackMessageDTO {
  return {
    id: row.id,
    seq: row.seq,
    sender: row.sender,
    content: displayContent(row.content),
    hasText: row.content !== '',
    images: row.images.map(toImageDTO),
    createdAt: row.createdAt.toISOString(),
  };
}

/** 管理端看到的消息：带所属反馈单与用户设备信息 */
export function toAdminMessageDTO(row: IMessageWithImages): AdminMessageDTO {
  return {
    ...toUserMessageDTO(row),
    ticketId: row.ticketId,
    clientInfo: row.clientInfo,
    diagnostics: row.diagnostics ?? null,
    readAt: row.readAt?.toISOString() ?? null,
  };
}

/** 反馈单 */
export function toTicketDTO(row: FeedbackTicketRow): FeedbackTicketDTO {
  return {
    id: row.id,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    lastMessageAt: row.lastMessageAt.toISOString(),
  };
}

/** 管理端对话详情：对话信息、用户读到哪条，与全部反馈单 */
export function toAdminConversationDTO({ conversation, tickets }: IAdminConversation): AdminConversationDTO {
  return {
    id: conversation.id,
    product: conversation.product,
    userId: conversation.userId,
    userReadSeq: conversation.userReadSeq,
    createdAt: conversation.createdAt.toISOString(),
    tickets: tickets.map(toTicketDTO),
  };
}

/** 截取正文摘要；按字符截取，避免把 emoji 等代理对切成两半 */
export function toPreview(content: string): string {
  const chars = Array.from(content);
  return chars.length <= MESSAGE_PREVIEW_LENGTH ? content : chars.slice(0, MESSAGE_PREVIEW_LENGTH).join('');
}
