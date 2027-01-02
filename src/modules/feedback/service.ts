/**
 * 意见反馈的数据读写与反馈单规则。
 *
 * 用户端函数都显式接收产品与 userId，查询一律按用户过滤；管理端函数按 ID 访问，权限由路由层把关。
 * 写消息、改状态都先锁住所属对话行，同一对话的写操作串行执行，保证「最多一单待处理」与消息去重成立。
 * 用户注销时整段删除该用户全部产品下的反馈；发消息与注销先取同一用户的 advisory lock 串行执行。
 * 注销编排在删反馈之前已经把用户写进注销名单（shared/deleted-users.ts），发消息取到锁后再查一次名单，
 * 命中返回 403 ACCOUNT_DELETED，保证删除之后不会有并发的发消息重建数据。
 */
import { and, asc, desc, eq, gt, inArray, lt, lte, max, sql } from 'drizzle-orm';

import type { ProductCode } from '../../config/products.js';
import { db, type DbTransaction } from '../../db/index.js';
import {
  feedbackAnonymizedTickets,
  feedbackConversations,
  feedbackImages,
  feedbackMessages,
  feedbackTickets,
  type FeedbackConversationRow,
  type FeedbackMessageRow,
  type FeedbackSender,
  type FeedbackTicketRow,
  type FeedbackTicketStatus,
  type IFeedbackClientInfo,
  type IFeedbackDiagnostic,
} from '../../db/schema.js';
import { isUserDeleted } from '../../shared/deleted-users.js';
import { accountDeleted, messageIdConflict, notFound, ticketNotLatest } from '../../shared/errors.js';
import { type IPage, toPage } from '../../shared/pagination.js';
import { deleteUserFeedback, type IUserFeedbackDeletionOps } from './account-deletion.js';
import { attachImages, type IMessageWithImages, loadImages, lockUserFeedback, storeImage } from './images.js';
import { notifyNewFeedback, shouldNotifyFeedback } from './notify.js';
import type { AdminTicketListQuery } from './schemas.js';

/** 写入一条消息所需的内容 */
export interface INewMessage {
  /** 客户端生成的消息 ID */
  id: string;
  /** 已去掉首尾空白的正文；只发图片时是空串 */
  content: string;
  /** 用户消息附带的设备信息；管理员消息为 null */
  clientInfo: IFeedbackClientInfo | null;
  /** 用户勾选后附带的 MetricKit 诊断；没有附带或管理员消息为 null */
  diagnostics: IFeedbackDiagnostic[] | null;
  /** 已经传好的图片 ID（小写），按显示顺序；没有时是空数组 */
  imageIds: readonly string[];
}

/** 管理端反馈单列表中的一项 */
export interface IAdminTicketItem {
  ticket: FeedbackTicketRow;
  product: string;
  userId: string;
  /** 本单最新一条消息；正常情况下一定存在 */
  lastMessage: FeedbackMessageRow | null;
}

/** 管理端对话详情 */
export interface IAdminConversation {
  conversation: FeedbackConversationRow;
  /** 全部反馈单，从旧到新；管理员刚打开、还没发消息的对话是空数组 */
  tickets: FeedbackTicketRow[];
}

/** 查找用户在某产品下的对话；还没发过消息时不存在 */
async function findUserConversation(
  product: ProductCode,
  userId: string,
): Promise<FeedbackConversationRow | undefined> {
  const [row] = await db
    .select()
    .from(feedbackConversations)
    .where(and(eq(feedbackConversations.product, product), eq(feedbackConversations.userId, userId)))
    .limit(1);
  return row;
}

/** 按序号倒序分页拉取对话中的消息 */
async function listConversationMessages(
  conversationId: string,
  before: number | undefined,
  limit: number,
): Promise<IPage<IMessageWithImages>> {
  const rows = await db
    .select()
    .from(feedbackMessages)
    .where(
      and(
        eq(feedbackMessages.conversationId, conversationId),
        before === undefined ? undefined : lt(feedbackMessages.seq, before),
      ),
    )
    .orderBy(desc(feedbackMessages.seq))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => row.seq);
  return { items: await loadImages(db, page.items), nextBefore: page.nextBefore };
}

/** 统计对话中序号大于已读位置的管理员消息 */
async function countUnread(conversation: FeedbackConversationRow): Promise<number> {
  return db.$count(
    feedbackMessages,
    and(
      eq(feedbackMessages.conversationId, conversation.id),
      eq(feedbackMessages.sender, 'admin'),
      gt(feedbackMessages.seq, conversation.userReadSeq),
    ),
  );
}

/** 对话的最新一单：新消息只归入最新一单，所以最新消息序号最大的就是最新一单 */
async function findLatestTicket(tx: DbTransaction, conversationId: string): Promise<FeedbackTicketRow | undefined> {
  const [row] = await tx
    .select()
    .from(feedbackTickets)
    .where(eq(feedbackTickets.conversationId, conversationId))
    .orderBy(desc(feedbackTickets.lastMessageSeq))
    .limit(1);
  return row;
}

/**
 * 决定新消息归入哪一单。
 *
 * 用户消息：最新一单待处理就归入它，否则新开一单待处理。
 * 管理员消息：归入最新一单且不改状态；对话是管理员主动发起、还没有单时，新开一单直接算已处理——
 * 没有要我们处理的事，等用户回复了再按上面的规则新开一单待处理。
 */
async function resolveTicketId(tx: DbTransaction, conversationId: string, sender: FeedbackSender): Promise<string> {
  const latest = await findLatestTicket(tx, conversationId);
  if (latest !== undefined && (sender === 'admin' || latest.status === 'pending')) {
    return latest.id;
  }
  // 消息写入后才知道序号，先占 0，同一事务内随即更新
  const [created] = await tx
    .insert(feedbackTickets)
    .values({
      conversationId,
      lastMessageSeq: 0,
      ...(sender === 'admin' ? { status: 'resolved' as const, resolvedAt: sql`now()` } : {}),
    })
    .returning({ id: feedbackTickets.id });
  if (created === undefined) {
    throw new Error('新建反馈单未返回结果');
  }
  return created.id;
}

/**
 * 在已锁住的对话中追加一条消息，并更新所属反馈单的最新消息。
 *
 * 同一 ID 重发时返回已有消息（isNew 为 false），不重复写入；ID 已被其他对话或另一发送方使用时返回 409。
 */
async function appendMessage(
  tx: DbTransaction,
  conversationId: string,
  sender: FeedbackSender,
  message: INewMessage,
): Promise<{ message: FeedbackMessageRow; isNew: boolean }> {
  const messageId = message.id.toLowerCase();
  const [existing] = await tx.select().from(feedbackMessages).where(eq(feedbackMessages.id, messageId)).limit(1);
  if (existing !== undefined) {
    if (existing.conversationId === conversationId && existing.sender === sender) {
      return { message: existing, isNew: false };
    }
    throw messageIdConflict();
  }

  const ticketId = await resolveTicketId(tx, conversationId, sender);
  const [inserted] = await tx
    .insert(feedbackMessages)
    .values({
      id: messageId,
      conversationId,
      ticketId,
      sender,
      content: message.content,
      clientInfo: message.clientInfo,
      diagnostics: message.diagnostics,
    })
    // 其他对话并发写入了同一个 ID：不插入，按冲突处理
    .onConflictDoNothing({ target: feedbackMessages.id })
    .returning();
  if (inserted === undefined) {
    throw messageIdConflict();
  }

  await tx
    .update(feedbackTickets)
    .set({ lastMessageSeq: inserted.seq, lastMessageAt: inserted.createdAt })
    .where(eq(feedbackTickets.id, ticketId));
  return { message: inserted, isNew: true };
}

/**
 * 追加一条消息并挂上它的图片，返回带图片的消息；重发时图片已经挂在这条消息上，不再挂。
 *
 * 要在已锁住的对话中调用。
 */
async function appendMessageWithImages(
  tx: DbTransaction,
  conversation: Pick<FeedbackConversationRow, 'id' | 'product' | 'userId'>,
  sender: FeedbackSender,
  message: INewMessage,
): Promise<{ message: IMessageWithImages; isNew: boolean }> {
  const { message: saved, isNew } = await appendMessage(tx, conversation.id, sender, message);
  if (isNew) {
    await attachImages(tx, saved.id, { product: conversation.product, userId: conversation.userId }, message.imageIds);
  }
  const [result] = await loadImages(tx, [saved]);
  if (result === undefined) {
    throw new Error('保存消息后未返回结果');
  }
  return { message: result, isNew };
}

/** 同一对话里紧挨着这条消息的上一条；它是第一条时返回 undefined */
async function findPreviousMessage(
  tx: DbTransaction,
  message: FeedbackMessageRow,
): Promise<Pick<FeedbackMessageRow, 'sender' | 'ticketId'> | undefined> {
  const [row] = await tx
    .select({ sender: feedbackMessages.sender, ticketId: feedbackMessages.ticketId })
    .from(feedbackMessages)
    .where(and(eq(feedbackMessages.conversationId, message.conversationId), lt(feedbackMessages.seq, message.seq)))
    .orderBy(desc(feedbackMessages.seq))
    .limit(1);
  return row;
}

// ---------------------------------------------------------------------------
// 用户端
// ---------------------------------------------------------------------------

/** 分页拉取用户自己的反馈消息；还没发过消息时返回空列表 */
export async function listUserMessages(
  product: ProductCode,
  userId: string,
  before: number | undefined,
  limit: number,
): Promise<IPage<IMessageWithImages>> {
  const conversation = await findUserConversation(product, userId);
  if (conversation === undefined) {
    return { items: [], nextBefore: null };
  }
  return listConversationMessages(conversation.id, before, limit);
}

/**
 * 锁住用户在某产品下的对话，还没有时先创建。
 *
 * 鉴权或核对名单之后用户才发起注销时，前面的检查拦不住；这里取到用户级的锁后再查一次注销名单，避免注销删完又重建对话。
 *
 * @throws 403 ACCOUNT_DELETED 用户已注销
 */
async function lockOrCreateConversation(
  tx: DbTransaction,
  product: ProductCode,
  userId: string,
): Promise<FeedbackConversationRow> {
  await lockUserFeedback(tx, userId);
  if (await isUserDeleted(userId, tx)) {
    throw accountDeleted();
  }
  await tx
    .insert(feedbackConversations)
    .values({ product, userId })
    .onConflictDoNothing({ target: [feedbackConversations.product, feedbackConversations.userId] });
  const [conversation] = await tx
    .select()
    .from(feedbackConversations)
    .where(and(eq(feedbackConversations.product, product), eq(feedbackConversations.userId, userId)))
    .for('update');
  if (conversation === undefined) {
    throw new Error('创建反馈对话后未查到');
  }
  return conversation;
}

/** 用户发一条反馈消息；第一次发时创建对话。存好后按需提醒管理员，提醒失败不影响用户 */
export async function sendUserMessage(
  product: ProductCode,
  userId: string,
  message: INewMessage,
): Promise<IMessageWithImages> {
  const { result, shouldNotify } = await db.transaction(async (tx) => {
    const conversation = await lockOrCreateConversation(tx, product, userId);
    const { message: result, isNew } = await appendMessageWithImages(tx, conversation, 'user', message);
    return { result, shouldNotify: isNew && shouldNotifyFeedback(result, await findPreviousMessage(tx, result)) };
  });
  if (shouldNotify) {
    // 事务提交后再推，也不等它：Bark 慢或挂了都不能拖住用户发消息
    void notifyNewFeedback(product);
  }
  return result;
}

/**
 * 把用户已读位置推进到 seq，返回推进后的未读数。
 *
 * 只前进不后退；seq 超过对话实际最新序号时按最新序号算，避免以后的回复被提前算作已读。
 * 这次新读到的管理员消息记下已读时间，给管理端看；先锁对话行，同时上报两次也只记第一次的时间。
 */
export async function markUserRead(product: ProductCode, userId: string, seq: number): Promise<number> {
  const conversation = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(feedbackConversations)
      .where(and(eq(feedbackConversations.product, product), eq(feedbackConversations.userId, userId)))
      .for('update');
    if (locked === undefined) {
      return undefined;
    }
    const [latest] = await tx
      .select({ seq: max(feedbackMessages.seq) })
      .from(feedbackMessages)
      .where(eq(feedbackMessages.conversationId, locked.id));
    const readSeq = Math.min(seq, latest?.seq ?? 0);
    if (readSeq <= locked.userReadSeq) {
      return locked;
    }
    await tx
      .update(feedbackMessages)
      .set({ readAt: sql`now()` })
      .where(
        and(
          eq(feedbackMessages.conversationId, locked.id),
          eq(feedbackMessages.sender, 'admin'),
          gt(feedbackMessages.seq, locked.userReadSeq),
          lte(feedbackMessages.seq, readSeq),
        ),
      );
    await tx
      .update(feedbackConversations)
      .set({ userReadSeq: readSeq })
      .where(eq(feedbackConversations.id, locked.id));
    return { ...locked, userReadSeq: readSeq };
  });
  return conversation === undefined ? 0 : countUnread(conversation);
}

/** 用户的未读管理员消息数；还没发过消息时为 0 */
export async function countUserUnread(product: ProductCode, userId: string): Promise<number> {
  const conversation = await findUserConversation(product, userId);
  return conversation === undefined ? 0 : countUnread(conversation);
}

// ---------------------------------------------------------------------------
// 管理端
// ---------------------------------------------------------------------------

/** 按状态、产品筛选反馈单，按最新消息倒序分页 */
export async function listAdminTickets(filter: AdminTicketListQuery): Promise<IPage<IAdminTicketItem>> {
  const rows = await db
    .select({
      ticket: feedbackTickets,
      product: feedbackConversations.product,
      userId: feedbackConversations.userId,
    })
    .from(feedbackTickets)
    .innerJoin(feedbackConversations, eq(feedbackTickets.conversationId, feedbackConversations.id))
    .where(
      and(
        filter.status === undefined ? undefined : eq(feedbackTickets.status, filter.status),
        filter.product === undefined ? undefined : eq(feedbackConversations.product, filter.product),
        filter.before === undefined ? undefined : lt(feedbackTickets.lastMessageSeq, filter.before),
      ),
    )
    .orderBy(desc(feedbackTickets.lastMessageSeq))
    .limit(filter.limit + 1);
  const page = toPage(rows, filter.limit, (row) => row.ticket.lastMessageSeq);

  const lastSeqs = page.items.map((row) => row.ticket.lastMessageSeq);
  const lastMessages =
    lastSeqs.length === 0
      ? []
      : await db.select().from(feedbackMessages).where(inArray(feedbackMessages.seq, lastSeqs));
  const messageBySeq = new Map(lastMessages.map((message) => [message.seq, message]));

  return {
    items: page.items.map((row) => ({ ...row, lastMessage: messageBySeq.get(row.ticket.lastMessageSeq) ?? null })),
    nextBefore: page.nextBefore,
  };
}

/**
 * 管理员主动发起对话：打开用户在某产品下的对话，还没有时创建一个空的。
 *
 * 只打开、不发消息时用户那边什么都看不到，反馈单列表里也没有；之后和回复一样发消息。
 * 调用方要先核对过这个用户存在，这里只拦已注销的。
 *
 * @throws 403 ACCOUNT_DELETED 用户已注销
 */
export async function openAdminConversation(product: ProductCode, userId: string): Promise<IAdminConversation> {
  const { id } = await db.transaction((tx) => lockOrCreateConversation(tx, product, userId));
  return getAdminConversation(id);
}

/** 对话信息与它的全部反馈单 */
export async function getAdminConversation(conversationId: string): Promise<IAdminConversation> {
  const [conversation] = await db
    .select()
    .from(feedbackConversations)
    .where(eq(feedbackConversations.id, conversationId))
    .limit(1);
  if (conversation === undefined) {
    throw notFound('对话不存在');
  }
  const tickets = await db
    .select()
    .from(feedbackTickets)
    .where(eq(feedbackTickets.conversationId, conversationId))
    .orderBy(asc(feedbackTickets.lastMessageSeq));
  return { conversation, tickets };
}

/** 管理端分页拉取对话消息 */
export async function listAdminMessages(
  conversationId: string,
  before: number | undefined,
  limit: number,
): Promise<IPage<IMessageWithImages>> {
  const exists = await db.$count(feedbackConversations, eq(feedbackConversations.id, conversationId));
  if (exists === 0) {
    throw notFound('对话不存在');
  }
  return listConversationMessages(conversationId, before, limit);
}

/**
 * 管理员传一张图片，之后随回复发出；归属是对话的用户。
 *
 * @param imageId 客户端生成的图片 ID，已转成小写
 * @throws 404 对话不存在；其余同 storeImage
 */
export async function storeAdminImage(conversationId: string, imageId: string, jpeg: Uint8Array): Promise<void> {
  const [conversation] = await db
    .select({ product: feedbackConversations.product, userId: feedbackConversations.userId })
    .from(feedbackConversations)
    .where(eq(feedbackConversations.id, conversationId))
    .limit(1);
  if (conversation === undefined) {
    throw notFound('对话不存在');
  }
  await storeImage(conversation, imageId, jpeg);
}

/** 管理员发一条消息，归入对话最新一单，不改变状态；对话里还没有单时新开一单，算已处理 */
export async function sendAdminMessage(conversationId: string, message: INewMessage): Promise<IMessageWithImages> {
  return db.transaction(async (tx) => {
    const [conversation] = await tx
      .select({
        id: feedbackConversations.id,
        product: feedbackConversations.product,
        userId: feedbackConversations.userId,
      })
      .from(feedbackConversations)
      .where(eq(feedbackConversations.id, conversationId))
      .for('update');
    if (conversation === undefined) {
      throw notFound('对话不存在');
    }
    const { message: saved } = await appendMessageWithImages(tx, conversation, 'admin', message);
    return saved;
  });
}

/**
 * 修改反馈单状态。状态没变时直接返回；只能把对话最新一单改回待处理。
 */
export async function updateTicketStatus(ticketId: string, status: FeedbackTicketStatus): Promise<FeedbackTicketRow> {
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({ conversationId: feedbackTickets.conversationId })
      .from(feedbackTickets)
      .where(eq(feedbackTickets.id, ticketId))
      .limit(1);
    if (found === undefined) {
      throw notFound('反馈单不存在');
    }
    // 锁住所属对话后再读一次，避免与用户发消息新开单交错
    await tx
      .select({ id: feedbackConversations.id })
      .from(feedbackConversations)
      .where(eq(feedbackConversations.id, found.conversationId))
      .for('update');
    const [ticket] = await tx.select().from(feedbackTickets).where(eq(feedbackTickets.id, ticketId)).limit(1);
    if (ticket === undefined) {
      throw notFound('反馈单不存在');
    }
    if (ticket.status === status) {
      return ticket;
    }

    if (status === 'pending') {
      const latest = await findLatestTicket(tx, ticket.conversationId);
      if (latest?.id !== ticket.id) {
        throw ticketNotLatest();
      }
    }
    const [updated] = await tx
      .update(feedbackTickets)
      .set({ status, resolvedAt: status === 'resolved' ? new Date() : null })
      .where(eq(feedbackTickets.id, ticketId))
      .returning();
    if (updated === undefined) {
      throw new Error('更新反馈单状态未返回结果');
    }
    return updated;
  });
}

/** 全部产品的待处理反馈单数 */
export async function countPendingTickets(): Promise<number> {
  return db.$count(feedbackTickets, eq(feedbackTickets.status, 'pending'));
}

// ---------------------------------------------------------------------------
// 注销账号
// ---------------------------------------------------------------------------

/**
 * 删除用户在所有产品下的反馈：先把反馈单匿名后存进 feedback_anonymized_tickets，
 * 再按 图片 → 消息 → 反馈单 → 对话 的外键顺序删除。整个过程在一个事务里，任何一步失败都整体回滚。
 *
 * 对话按 id 排序后加锁，和发消息、管理员回复、改状态的「先锁对话行」串行，避免死锁。
 *
 * 调用方（注销编排）必须先把用户写进注销名单再调这里。事务开头取用户级 advisory lock：
 * 已经在发的消息会先写完、再被这里删掉；之后取到锁的发消息会查到注销名单，返回 403 ACCOUNT_DELETED。
 *
 * @returns 删除的对话数；用户没有反馈数据时为 0
 */
export async function deleteUserFeedbackData(userId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await lockUserFeedback(tx, userId);

    const ops: IUserFeedbackDeletionOps = {
      lockUserConversations: (id) =>
        tx
          .select({ id: feedbackConversations.id, product: feedbackConversations.product })
          .from(feedbackConversations)
          .where(eq(feedbackConversations.userId, id))
          .orderBy(asc(feedbackConversations.id))
          .for('update'),
      listTickets: (conversationIds) =>
        tx
          .select({
            conversationId: feedbackTickets.conversationId,
            status: feedbackTickets.status,
            createdAt: feedbackTickets.createdAt,
            resolvedAt: feedbackTickets.resolvedAt,
            lastMessageAt: feedbackTickets.lastMessageAt,
          })
          .from(feedbackTickets)
          .where(inArray(feedbackTickets.conversationId, conversationIds)),
      saveAnonymizedTickets: async (rows) => {
        await tx.insert(feedbackAnonymizedTickets).values(rows);
      },
      deleteImages: async (id) => {
        await tx.delete(feedbackImages).where(eq(feedbackImages.userId, id));
      },
      deleteConversations: async (conversationIds) => {
        await tx.delete(feedbackMessages).where(inArray(feedbackMessages.conversationId, conversationIds));
        await tx.delete(feedbackTickets).where(inArray(feedbackTickets.conversationId, conversationIds));
        await tx.delete(feedbackConversations).where(inArray(feedbackConversations.id, conversationIds));
      },
    };
    return deleteUserFeedback(userId, ops);
  });
}
