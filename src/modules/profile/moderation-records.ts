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

/** 审核记录保留多少天 */
export const MODERATION_RECORD_RETENTION_DAYS = 180;

/** 一天的毫秒数 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** 写一条审核记录，并删掉超过保留期的旧记录 */
export async function recordModeration(
  userId: string,
  product: ProductCode,
  kind: ContentModerationKind,
  verdict: IModerationVerdict,
): Promise<void> {
  await db.insert(contentModerationRecords).values({
    userId,
    product,
    kind,
    isAllowed: verdict.isAllowed,
    riskLevel: verdict.riskLevel,
    labels: verdict.labels,
    requestId: verdict.requestId,
  });
  const cutoff = new Date(Date.now() - MODERATION_RECORD_RETENTION_DAYS * DAY_MS);
  await db.delete(contentModerationRecords).where(lt(contentModerationRecords.createdAt, cutoff));
}

/** 注销时删掉用户的全部审核记录，返回删除的行数 */
export async function deleteUserModerationRecords(userId: string): Promise<number> {
  const rows = await db
    .delete(contentModerationRecords)
    .where(eq(contentModerationRecords.userId, userId))
    .returning({ id: contentModerationRecords.id });
  return rows.length;
}
