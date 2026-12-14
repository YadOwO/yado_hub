/**
 * 内容审核记录的读写：每审一次头像或昵称写一行，留作合规记录（谁、什么时候、审什么、结论），不存图片和昵称原文。
 *
 * 记录保留 180 天：每次写入时顺手删掉 180 天以前的行（有 created_at 索引，删的量很小）；用户注销时删掉这个用户的全部行。
 */
import { eq, lt } from 'drizzle-orm';

import type { ProductCode } from '../../config/products.js';
import { db } from '../../db/index.js';
import { contentModerationRecords, type ContentModerationKind } from '../../db/schema.js';
import type { IModerationVerdict } from '../../shared/aliyun-green.js';
import { isUserDeleted } from '../../shared/deleted-users.js';
import { accountDeleted } from '../../shared/errors.js';
import { lockUserScope } from '../../shared/user-lock.js';

/** 审核记录保留多少天 */
export const MODERATION_RECORD_RETENTION_DAYS = 180;

/** 一天的毫秒数 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** 审核记录取用户级 advisory lock 用的 scope：写记录与注销删记录必须用同一个值，把两者串行起来 */
const MODERATION_RECORDS_LOCK_SCOPE = 'content_moderation_user';

/**
 * 写一条审核记录，并删掉超过保留期的旧记录。
 *
 * 写入前取用户锁并再查一次注销名单：审核要等几秒，用户可能在这期间从另一台设备注销，
 * 注销删完审核记录之后不能再写回新行。
 *
 * @throws 403 ACCOUNT_DELETED 用户已在注销名单里（改资料与注销同时发生、注销先写进名单）
 */
export async function recordModeration(
  userId: string,
  product: ProductCode,
  kind: ContentModerationKind,
  verdict: IModerationVerdict,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockUserScope(tx, MODERATION_RECORDS_LOCK_SCOPE, userId);
    if (await isUserDeleted(userId, tx)) {
      throw accountDeleted();
    }
    await tx.insert(contentModerationRecords).values({
      userId,
      product,
      kind,
      isAllowed: verdict.isAllowed,
      riskLevel: verdict.riskLevel,
      labels: verdict.labels,
      requestId: verdict.requestId,
    });
  });
  const cutoff = new Date(Date.now() - MODERATION_RECORD_RETENTION_DAYS * DAY_MS);
  await db.delete(contentModerationRecords).where(lt(contentModerationRecords.createdAt, cutoff));
}

/**
 * 注销时删掉用户的全部审核记录，返回删除的行数。
 *
 * 先取与 recordModeration 相同的用户锁：正在写的记录要么在这之前提交、被这里删掉，要么在这之后查到注销名单而不写。
 */
export async function deleteUserModerationRecords(userId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await lockUserScope(tx, MODERATION_RECORDS_LOCK_SCOPE, userId);
    const rows = await tx
      .delete(contentModerationRecords)
      .where(eq(contentModerationRecords.userId, userId))
      .returning({ id: contentModerationRecords.id });
    return rows.length;
  });
}
