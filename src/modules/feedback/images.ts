/**
 * 反馈图片：上传、随消息发出、读取与定时清理。
 *
 * 顺序是先传图、再发消息：App 逐张 PUT，都成功后发消息时带上图片 ID，这里把图片挂到消息上。
 * 管理员回复的图片也一样，归属写的是对话的用户：用户能读，注销时一起删，180 天后一起清。
 * 图片存在数据库里（见 db/schema.ts 的 feedbackImages），只能登录后经接口取，没有可以转发的地址。
 *
 * 清理：传了超过一天还没发出去的整行删掉；存满 180 天的只清空字节、留下行，界面显示「图片已过期」。
 */
import { and, asc, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';

import { db, type DbTransaction } from '../../db/index.js';
import { feedbackImages, type FeedbackImageRow, type FeedbackMessageRow } from '../../db/schema.js';
import { isUserDeleted } from '../../shared/deleted-users.js';
import {
  accountDeleted,
  badRequest,
  errorName,
  feedbackImageIdConflict,
  feedbackImageMissing,
  notFound,
  payloadTooLarge,
} from '../../shared/errors.js';
import { readJpegSize } from '../../shared/image.js';
import { lockUserScope } from '../../shared/user-lock.js';
import { IMAGE_MAX_BYTES } from './schemas.js';

/** 一小时的毫秒数 */
const HOUR_MS = 60 * 60 * 1000;

/** 传了还没随消息发出的图片保留多久 */
export const UNSENT_IMAGE_TTL_MS = 24 * HOUR_MS;

/** 发出去的图片保存多久；和隐私政策里写的 180 天一致，改这里要一起改 */
export const IMAGE_RETENTION_MS = 180 * 24 * HOUR_MS;

/** 多久清理一次 */
const CLEANUP_INTERVAL_MS = 6 * HOUR_MS;

/** 启动后多久第一次清理，不和启动抢资源 */
const CLEANUP_INITIAL_DELAY_MS = 60_000;

/** 图片的归属：哪个用户在哪个产品里的对话；管理员传的也归对话的用户 */
export interface IImageOwner {
  /** 产品代号；管理端用库里存的，可能是已下线的产品 */
  product: string;
  userId: string;
}

/** 随消息返回的图片信息，不含字节 */
export interface IFeedbackImageInfo extends Pick<FeedbackImageRow, 'id' | 'width' | 'height'> {
  /** 过了保存期，字节已清空 */
  isExpired: boolean;
}

/** 带图片信息的消息 */
export interface IMessageWithImages extends FeedbackMessageRow {
  /** 按发送时的顺序；没有时是空数组 */
  images: IFeedbackImageInfo[];
}

/**
 * 取该用户的事务级 advisory lock，把同一用户的传图、发消息与注销串行起来；事务结束时自动释放。
 *
 * 只有这几条路径取这把锁，而且都在锁对话行之前取；管理员回复、改状态不取它，所以不会死锁。
 */
export async function lockUserFeedback(tx: DbTransaction, userId: string): Promise<void> {
  await lockUserScope(tx, 'feedback_user', userId);
}

/**
 * 存一张图片。同一个人用同一个 ID 重传时直接算成功，不改已存的内容。
 *
 * @param id 客户端生成的图片 ID，已转成小写
 * @throws 400 为空、不是 JPEG 或文件残缺；413 超过 1 MiB
 * @throws 403 ACCOUNT_DELETED 与注销同时发生、注销先完成；409 FEEDBACK_IMAGE_ID_CONFLICT ID 被别人用了
 */
export async function storeImage(owner: IImageOwner, id: string, jpeg: Uint8Array): Promise<void> {
  if (jpeg.length > IMAGE_MAX_BYTES) {
    throw payloadTooLarge('图片不能超过 1 MiB');
  }
  const size = readJpegSize(jpeg);
  if (size === null) {
    throw badRequest('只接受完整的 JPEG 图片');
  }
  await db.transaction(async (tx) => {
    await lockUserFeedback(tx, owner.userId);
    // 和发消息一样：取到锁后再查注销名单，避免注销删完又写进新图片
    if (await isUserDeleted(owner.userId, tx)) {
      throw accountDeleted();
    }
    const inserted = await tx
      .insert(feedbackImages)
      .values({ id, ...owner, ...size, data: jpeg })
      .onConflictDoNothing({ target: feedbackImages.id })
      .returning({ id: feedbackImages.id });
    if (inserted.length > 0) {
      return;
    }
    const isOwn = await tx.$count(
      feedbackImages,
      and(eq(feedbackImages.id, id), eq(feedbackImages.product, owner.product), eq(feedbackImages.userId, owner.userId)),
    );
    if (isOwn === 0) {
      throw feedbackImageIdConflict();
    }
  });
}

/**
 * 把传好的图片挂到刚写入的消息上，在发消息的事务里调用；有一张对不上就抛错，整条消息回滚。
 *
 * @param imageIds 小写的图片 ID，按显示顺序，不重复
 * @throws 409 FEEDBACK_IMAGE_MISSING 图片没传成、被清理了、不是本人的，或已经在别的消息里
 */
export async function attachImages(
  tx: DbTransaction,
  messageId: string,
  owner: IImageOwner,
  imageIds: readonly string[],
): Promise<void> {
  for (const [position, id] of imageIds.entries()) {
    const updated = await tx
      .update(feedbackImages)
      .set({ messageId, position })
      .where(
        and(
          eq(feedbackImages.id, id),
          eq(feedbackImages.product, owner.product),
          eq(feedbackImages.userId, owner.userId),
          isNull(feedbackImages.messageId),
        ),
      )
      .returning({ id: feedbackImages.id });
    if (updated.length === 0) {
      throw feedbackImageMissing();
    }
  }
}

/** 给一批消息补上图片信息，只查一次库，不读图片字节 */
export async function loadImages(
  source: typeof db | DbTransaction,
  messages: readonly FeedbackMessageRow[],
): Promise<IMessageWithImages[]> {
  if (messages.length === 0) {
    return [];
  }
  const rows = await source
    .select({
      id: feedbackImages.id,
      messageId: feedbackImages.messageId,
      width: feedbackImages.width,
      height: feedbackImages.height,
      isExpired: sql<boolean>`${feedbackImages.data} is null`,
    })
    .from(feedbackImages)
    .where(
      inArray(
        feedbackImages.messageId,
        messages.map((message) => message.id),
      ),
    )
    .orderBy(asc(feedbackImages.position));
  return messages.map((message) => ({
    ...message,
    images: rows
      .filter((row) => row.messageId === message.id)
      .map(({ id, width, height, isExpired }) => ({ id, width, height, isExpired })),
  }));
}

/**
 * 读一张图片的字节。
 *
 * @param owner 用户端必须传，只能读自己的；管理端传 null
 * @throws 404 图片不存在、不是本人的，或过了保存期
 */
export async function readImage(id: string, owner: IImageOwner | null): Promise<Uint8Array> {
  const [row] = await db
    .select({ data: feedbackImages.data })
    .from(feedbackImages)
    .where(
      and(
        eq(feedbackImages.id, id),
        owner === null ? undefined : eq(feedbackImages.product, owner.product),
        owner === null ? undefined : eq(feedbackImages.userId, owner.userId),
      ),
    )
    .limit(1);
  if (row === undefined || row.data === null) {
    throw notFound('图片不存在或已过期');
  }
  return row.data;
}

/**
 * 清理一遍：删掉传了超过一天还没发出去的，清空存满 180 天的字节。
 *
 * @returns 删掉的行数与清空的张数
 */
export async function cleanUpImages(now: Date = new Date()): Promise<{ unsentCount: number; expiredCount: number }> {
  const unsent = await db
    .delete(feedbackImages)
    .where(
      and(isNull(feedbackImages.messageId), lt(feedbackImages.createdAt, new Date(now.getTime() - UNSENT_IMAGE_TTL_MS))),
    )
    .returning({ id: feedbackImages.id });
  const expired = await db
    .update(feedbackImages)
    .set({ data: null })
    .where(
      and(isNotNull(feedbackImages.data), lt(feedbackImages.createdAt, new Date(now.getTime() - IMAGE_RETENTION_MS))),
    )
    .returning({ id: feedbackImages.id });
  return { unsentCount: unsent.length, expiredCount: expired.length };
}

/** 定时执行的一次清理；失败只记日志，下一轮再试 */
async function runCleanup(): Promise<void> {
  try {
    const result = await cleanUpImages();
    if (result.unsentCount > 0 || result.expiredCount > 0) {
      console.log(JSON.stringify({ event: 'feedback_images_cleaned', ...result }));
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'feedback_images_cleanup_failed', error: errorName(error) }));
  }
}

/** 开始定时清理，返回停止函数；计时器都 unref，不会拖住进程退出 */
export function startFeedbackImageCleanup(): () => void {
  const initial = setTimeout(() => void runCleanup(), CLEANUP_INITIAL_DELAY_MS);
  const interval = setInterval(() => void runCleanup(), CLEANUP_INTERVAL_MS);
  initial.unref();
  interval.unref();
  return () => {
    clearTimeout(initial);
    clearInterval(interval);
  };
}
