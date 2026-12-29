/**
 * 公告草稿的读写。管理端和 agent 共用：agent 写好内容，管理员在管理端打开、改、选发给谁，再发布。
 */
import { count, desc, eq } from 'drizzle-orm';

import type { ProductCode } from '../../config/products.js';
import { db } from '../../db/index.js';
import { announcementDrafts, announcements, type AnnouncementDraftRow } from '../../db/schema.js';
import { announcementDraftConflict } from '../../shared/errors.js';
import { lockUserScope } from '../../shared/user-lock.js';
import { isAgentAuthor } from './author.js';
import { AnnouncementDraftContentSchema, type AnnouncementDraftContent, type AnnouncementDraftDTO } from './schemas.js';
import { PUBLISH_LOCK } from './service.js';

/** 一个产品最多存几份草稿，防止写进来的量没有边 */
const MAX_DRAFTS = 50;

/** 转成接口返回的样子 */
function toDTO(row: AnnouncementDraftRow): AnnouncementDraftDTO {
  return {
    ...AnnouncementDraftContentSchema.parse(row.content),
    id: row.id,
    isByAgent: isAgentAuthor(row.createdBy),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** 全部草稿，最近改的在前；最多 MAX_DRAFTS 份，不分页 */
export async function listDrafts(product: ProductCode): Promise<AnnouncementDraftDTO[]> {
  const rows = await db
    .select()
    .from(announcementDrafts)
    .where(eq(announcementDrafts.product, product))
    .orderBy(desc(announcementDrafts.updatedAt));
  return rows.map(toDTO);
}

/**
 * 存草稿：没有就新建，有就整份换掉。
 *
 * 用户改过的草稿，agent 要带上看到的那一版的时间才能换掉，免得没看过就盖掉用户写的。
 *
 * @param seenUpdatedAt agent 看到的那一版的 `updatedAt`；管理员存时不用
 * @throws 409 这个 ID 已经发布过；用户改过、agent 没看过现在这一版；草稿太多
 */
export async function saveDraft(
  id: string,
  content: AnnouncementDraftContent,
  author: string,
  seenUpdatedAt: string | null = null,
): Promise<AnnouncementDraftDTO> {
  const { product } = content;
  const row = await db.transaction(async (tx) => {
    await lockUserScope(tx, PUBLISH_LOCK, product);
    const published = await tx.select({ id: announcements.id }).from(announcements).where(eq(announcements.id, id)).limit(1);
    if (published.length > 0) {
      throw announcementDraftConflict('这条已经发布了，不能再存成草稿');
    }
    const [existing] = await tx.select().from(announcementDrafts).where(eq(announcementDrafts.id, id)).limit(1);
    if (existing === undefined) {
      const [total] = await tx.select({ value: count() }).from(announcementDrafts).where(eq(announcementDrafts.product, product));
      if ((total?.value ?? 0) >= MAX_DRAFTS) {
        throw announcementDraftConflict(`草稿最多存 ${MAX_DRAFTS} 份，先删掉不用的`);
      }
    } else if (
      isAgentAuthor(author) &&
      existing.updatedBy !== author &&
      (seenUpdatedAt === null || new Date(seenUpdatedAt).getTime() !== existing.updatedAt.getTime())
    ) {
      throw announcementDraftConflict('用户改过这份草稿，先看过现在的内容再改');
    }
    const [saved] = await tx
      .insert(announcementDrafts)
      .values({ id, product, content, createdBy: author, updatedBy: author })
      .onConflictDoUpdate({ target: announcementDrafts.id, set: { product, content, updatedBy: author, updatedAt: new Date() } })
      .returning();
    return saved;
  });
  if (row === undefined) {
    throw new Error('存草稿没有返回数据');
  }
  return toDTO(row);
}

/** 删草稿；没有这份时也算成功，可重复调用 */
export async function deleteDraft(id: string): Promise<void> {
  await db.delete(announcementDrafts).where(eq(announcementDrafts.id, id));
}
