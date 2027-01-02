/**
 * 公告的读写：发布、停用、按人挑选、记「看过没有、点了什么」、领礼物、统计。
 *
 * 登录用户按人记（announcement_receipts），没登录的只记总数。写用户记录前取用户级 advisory lock 并再查一次注销名单，
 * 注销删完之后不会再写回来，做法和数据联动一致。
 */
import { isDeepStrictEqual } from 'node:util';

import { and, count, desc, eq, exists, gt, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';

import { env } from '../../config/env.js';
import type { ProductCode } from '../../config/products.js';
import { db, type DbTransaction } from '../../db/index.js';
import {
  announcementReceipts,
  announcementRecipients,
  announcements,
  type AnnouncementRow,
} from '../../db/schema.js';
import { isUserDeleted } from '../../shared/deleted-users.js';
import {
  accountDeleted,
  announcementFeatureExists,
  announcementTrialRequired,
  announcementUnavailable,
  badRequest,
  errorName,
  giftClaimFailed,
  notFound,
  serviceNotConfigured,
  tooManyRequests,
} from '../../shared/errors.js';
import { createLogtoManagementClient } from '../../shared/logto-management.js';
import { openObjectStore } from '../../shared/open-store.js';
import { type IPage, toPage } from '../../shared/pagination.js';
import { lockUserScope } from '../../shared/user-lock.js';
import { isAgentAuthor } from './author.js';
import {
  createAccountAgeLookup,
  createSingleAgeLookup,
  deliverGift,
  GIFT_SERVICE_NAME,
  isAccountEligible,
  LIST_AGE_LOOKUP_TIMEOUT_MS,
} from './gift.js';
import { isMediaOwned, mediaBaseUrl, uploadMedia, type MediaContentType } from './media.js';
import {
  AnnouncementContentSchema,
  type AdminAnnouncementDTO,
  type AnnouncementContent,
  type AnnouncementDTO,
  type AnnouncementEvent,
  type AnnouncementLanguage,
  type AnnouncementReceiptDTO,
  type GiftClaimResult,
  type PublishAnnouncement,
} from './schemas.js';
import { compareVersions, selectAnnouncements, type ICandidate } from './select.js';

/** 公告用户记录取 advisory lock 用的 scope：写记录与注销删记录必须用同一个值 */
const ANNOUNCEMENTS_LOCK_SCOPE = 'announcements_user';

/** 发布、存草稿时按产品排队用的锁：避免同时发两条把「一个版本一条」绕过去，也避免存草稿时互相覆盖 */
export const PUBLISH_LOCK = 'announcements_publish';

/** 同一个 agent 连续 24 小时最多发几条给所有人的公告；试发不算 */
const PUBLISHER_DAILY_LIMIT = 3;

/** 其中带礼物的最多几条 */
const PUBLISHER_DAILY_GIFT_LIMIT = 1;

/** 查账号注册时间；没配 Logto M2M 凭证时为 null，这时只给老账号的礼物谁都领不了 */
const lookupCreatedAt =
  env.logtoManagement === null ? null : createAccountAgeLookup(createLogtoManagementClient(env.logtoManagement));

/** 从库里的一行取出内容并校验；写入前校验过，这里对不上说明数据被手工改坏了 */
function contentOf(row: AnnouncementRow): AnnouncementContent {
  return AnnouncementContentSchema.parse({ texts: row.texts, media: row.media, action: row.action, gift: row.gift });
}

/** 还在生效的条件：没停用、没到结束时间 */
function isLive(now: Date): SQL | undefined {
  return and(isNull(announcements.stoppedAt), or(isNull(announcements.endsAt), gt(announcements.endsAt, now)));
}

/** 发给了这个用户的条件：发给所有人，或名单里有他 */
function isAddressedTo(userId: string): SQL | undefined {
  return or(
    eq(announcements.audience, 'all'),
    exists(
      db
        .select({ one: sql`1` })
        .from(announcementRecipients)
        .where(and(eq(announcementRecipients.announcementId, announcements.id), eq(announcementRecipients.userId, userId))),
    ),
  );
}

/** 转成参与挑选的一条；内容坏掉的跳过并记日志，不影响别的公告 */
function toCandidate(row: AnnouncementRow): ICandidate[] {
  try {
    return [{ ...contentOf(row), id: row.id, type: row.type, minVersion: row.minVersion, isTrial: row.isTrial, createdAt: row.createdAt }];
  } catch (error) {
    console.error(JSON.stringify({ event: 'announcement_content_invalid', id: row.id, error: errorName(error) }));
    return [];
  }
}

/** 没登录的人能看的公告：只有发给所有人的；带礼物但不给新账号领的不给看，免得登录后又说不能领 */
export async function listGuestAnnouncements(
  product: ProductCode,
  version: string,
  language: AnnouncementLanguage,
): Promise<AnnouncementDTO[]> {
  const rows = await db
    .select()
    .from(announcements)
    .where(and(eq(announcements.product, product), eq(announcements.audience, 'all'), isLive(new Date())));
  const candidates = rows.flatMap(toCandidate).filter((item) => item.gift?.allowsNewAccounts !== false);
  return selectAnnouncements(candidates, version, language);
}

/** 登录用户能看的公告：发给所有人的和点名发给他的；礼物已经领过、或他不能领的不给看 */
export async function listUserAnnouncements(
  userId: string,
  product: ProductCode,
  version: string,
  language: AnnouncementLanguage,
): Promise<AnnouncementDTO[]> {
  const rows = await db
    .select({ announcement: announcements, claimedAt: announcementReceipts.claimedAt })
    .from(announcements)
    .leftJoin(
      announcementReceipts,
      and(eq(announcementReceipts.announcementId, announcements.id), eq(announcementReceipts.userId, userId)),
    )
    .where(and(eq(announcements.product, product), isLive(new Date()), isAddressedTo(userId)));
  const lookupOnce =
    lookupCreatedAt === null ? null : createSingleAgeLookup(lookupCreatedAt, userId, LIST_AGE_LOOKUP_TIMEOUT_MS);
  const candidates: ICandidate[] = [];
  for (const candidate of rows.filter((row) => row.claimedAt === null).flatMap((row) => toCandidate(row.announcement))) {
    // 注册时间每次请求最多查一次、最多等 2 秒；查不到时只少不给新账号领的礼物，下次打开再看，不影响别的公告
    const isEligible =
      candidate.gift === null ||
      (await isAccountEligible(candidate.gift, candidate.createdAt, userId, lookupOnce).catch(() => false));
    if (isEligible) {
      candidates.push(candidate);
    }
  }
  return selectAnnouncements(candidates, version, language);
}

/**
 * 记一次没登录的人的事件，只加总数，不记是谁、不记版本。公告不存在、不是发给所有人的时什么都不做。
 */
export async function recordGuestEvent(product: ProductCode, id: string, event: AnnouncementEvent['event']): Promise<void> {
  const column = {
    shown: announcements.guestShownCount,
    primary: announcements.guestPrimaryCount,
    acknowledge: announcements.guestAcknowledgeCount,
    swipe: announcements.guestSwipeCount,
    dismiss: announcements.guestDismissCount,
  }[event];
  const key = {
    shown: 'guestShownCount',
    primary: 'guestPrimaryCount',
    acknowledge: 'guestAcknowledgeCount',
    swipe: 'guestSwipeCount',
    dismiss: 'guestDismissCount',
  }[event];
  await db
    .update(announcements)
    .set({ [key]: sql`${column} + 1` })
    .where(and(eq(announcements.id, id), eq(announcements.product, product), eq(announcements.audience, 'all')));
}

/** 取用户锁并确认没注销，再写这个用户的公告记录 */
async function writeUserRecord(userId: string, write: (tx: DbTransaction) => Promise<void>): Promise<void> {
  await db.transaction(async (tx) => {
    await lockUserScope(tx, ANNOUNCEMENTS_LOCK_SCOPE, userId);
    if (await isUserDeleted(userId, tx)) {
      throw accountDeleted();
    }
    await write(tx);
  });
}

/** 找发给了这个用户的公告（不管是否还在生效）；没有时返回 404，不说明是不存在还是没发给他 */
async function findAddressed(userId: string, product: ProductCode, id: string): Promise<AnnouncementRow> {
  const rows = await db
    .select()
    .from(announcements)
    .where(and(eq(announcements.id, id), eq(announcements.product, product), isAddressedTo(userId)))
    .limit(1);
  const row = rows[0];
  if (row === undefined) {
    throw notFound('没有这条公告');
  }
  return row;
}

/** 记登录用户的一次事件：第一次看到的时刻不变，点了什么以最后一次为准；停用之后补报的也收 */
export async function recordUserEvent(
  userId: string,
  product: ProductCode,
  id: string,
  { event, version }: AnnouncementEvent,
): Promise<void> {
  await findAddressed(userId, product, id);
  const key = { announcementId: id, userId, appVersion: version };
  await writeUserRecord(userId, async (tx) => {
    if (event === 'shown') {
      await tx.insert(announcementReceipts).values(key).onConflictDoNothing();
      return;
    }
    const action = { action: event, actionAt: new Date() };
    await tx
      .insert(announcementReceipts)
      .values({ ...key, ...action })
      .onConflictDoUpdate({ target: [announcementReceipts.announcementId, announcementReceipts.userId], set: action });
  });
}

/**
 * 领礼物：确认公告还在、发给了他、他能领，再让 yado_ai 入账，最后记下领取时刻。
 *
 * 入账成功但记领取时刻失败时，用户再点一次即可，yado_ai 不会重复入账。已经领过的随时可以重放，返回当时的结果。
 *
 * @throws 403 ACCOUNT_DELETED 与注销同时发生；404 没有这条；409 ANNOUNCEMENT_UNAVAILABLE 已结束、已停用、没有礼物或他不能领；502 GIFT_CLAIM_FAILED 可重试
 */
export async function claimAnnouncementGift(
  userId: string,
  product: ProductCode,
  id: string,
  version: string,
): Promise<GiftClaimResult> {
  const service = env.accountDeletionServices.find((item) => item.name === GIFT_SERVICE_NAME);
  if (service === undefined) {
    throw serviceNotConfigured('暂时还不能领取');
  }
  const row = await findAddressed(userId, product, id);
  const { gift } = contentOf(row);
  if (gift === null) {
    throw announcementUnavailable();
  }
  const receipts = await db
    .select({ claimedAt: announcementReceipts.claimedAt })
    .from(announcementReceipts)
    .where(and(eq(announcementReceipts.announcementId, id), eq(announcementReceipts.userId, userId)))
    .limit(1);
  if ((receipts[0]?.claimedAt ?? null) === null) {
    const isOver = row.stoppedAt !== null || (row.endsAt !== null && row.endsAt <= new Date());
    if (isOver) {
      throw announcementUnavailable();
    }
    // 只有查 Logto 注册时间会失败；App 只需要知道没领到、可以重试，所以换成接口约定的错误码
    const isEligible = await isAccountEligible(gift, row.createdAt, userId, lookupCreatedAt).catch(() => {
      throw giftClaimFailed();
    });
    if (!isEligible) {
      throw announcementUnavailable();
    }
  }
  const result = await deliverGift(service, userId, id, product, gift);
  const now = new Date();
  await writeUserRecord(userId, async (tx) => {
    await tx
      .insert(announcementReceipts)
      .values({ announcementId: id, userId, appVersion: version, action: 'primary', actionAt: now, claimedAt: now })
      .onConflictDoUpdate({
        target: [announcementReceipts.announcementId, announcementReceipts.userId],
        set: { action: 'primary', actionAt: now, claimedAt: sql`coalesce(${announcementReceipts.claimedAt}, now())` },
      });
  });
  console.log(JSON.stringify({ event: 'announcement_gift_claimed', announcementId: id, userId }));
  return result;
}

/**
 * 注销账号用：删除这个用户的公告记录和点名名单里的他，可重复调用。必须先写注销名单再调。
 *
 * @returns 删除的行数
 */
export async function deleteUserAnnouncementRecords(userId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await lockUserScope(tx, ANNOUNCEMENTS_LOCK_SCOPE, userId);
    const receipts = await tx
      .delete(announcementReceipts)
      .where(eq(announcementReceipts.userId, userId))
      .returning({ seq: announcementReceipts.seq });
    const recipients = await tx
      .delete(announcementRecipients)
      .where(eq(announcementRecipients.userId, userId))
      .returning({ seq: announcementRecipients.seq });
    return receipts.length + recipients.length;
  });
}

/** 存公告的视频或静态图，返回公开地址；用和头像同一个桶 */
export function storeAnnouncementMedia(product: ProductCode, contentType: MediaContentType, body: Uint8Array): Promise<string> {
  const storage = env.avatarStorage;
  if (storage === null) {
    throw serviceNotConfigured('没配对象存储，不能传视频和图片');
  }
  return uploadMedia(storage, openObjectStore(storage), product, contentType, body);
}

/** 试发的公告多久后自己结束 */
const TRIAL_DURATION_MS = 86_400_000;

/**
 * 正式发布前必须先试发过：这台服务器上有一条试发，而且用户看到的内容（类型、文字、视频、按钮、礼物）一模一样。
 *
 * 发给谁、最低版本、结束时间不影响弹窗的样子，试发后可以改。试发过期或停用了也算数。
 */
async function assertTrialPassed(tx: DbTransaction, input: PublishAnnouncement): Promise<void> {
  const { trialId, product, type, texts, media, action, gift } = input;
  if (trialId === null) {
    throw announcementTrialRequired('要先试发给自己看过，才能发给用户');
  }
  const [trial] = await tx
    .select()
    .from(announcements)
    .where(and(eq(announcements.id, trialId), eq(announcements.isTrial, true), eq(announcements.product, product)))
    .limit(1);
  if (trial === undefined) {
    throw announcementTrialRequired('这台服务器上没有试发过，先试发给自己看看');
  }
  if (trial.type !== type || !isDeepStrictEqual(contentOf(trial), AnnouncementContentSchema.parse({ texts, media, action, gift }))) {
    throw announcementTrialRequired('试发之后内容又改过，要重新试发');
  }
}

/** agent 代发给所有人前，看 24 小时内的额度用完没有。停用过的也算，免得靠反复停用绕过去 */
async function assertPublisherQuota(tx: DbTransaction, author: string, hasGift: boolean, now: Date): Promise<void> {
  const rows = await tx
    .select({ gift: announcements.gift })
    .from(announcements)
    .where(
      and(
        eq(announcements.createdBy, author),
        eq(announcements.audience, 'all'),
        gt(announcements.createdAt, new Date(now.getTime() - 86_400_000)),
      ),
    );
  if (rows.length >= PUBLISHER_DAILY_LIMIT) {
    throw tooManyRequests(`24 小时内最多代发 ${PUBLISHER_DAILY_LIMIT} 条给所有人的公告`);
  }
  if (hasGift && rows.filter((row) => row.gift !== null).length >= PUBLISHER_DAILY_GIFT_LIMIT) {
    throw tooManyRequests(`24 小时内最多代发 ${PUBLISHER_DAILY_GIFT_LIMIT} 条带礼物的公告`);
  }
}

/**
 * 发布一条公告，立即生效。同一 ID 重发返回原来那条，不改内容。正式发布前必须先试发过（见 assertTrialPassed）。
 *
 * @param author 发布人：管理员的 Logto 用户 ID，或 agentAuthor() 的结果（发给所有人时有每天的额度）
 * @throws 400 视频、图片不是自己传上来的，或结束时间已经过了；409 没试发过或试发后改了内容，或同一最低版本已有一条生效中的新功能；429 agent 今天的额度用完了
 */
export async function publishAnnouncement(input: PublishAnnouncement, author: string): Promise<AdminAnnouncementDTO> {
  const { id, product, type, minVersion, texts, media, action, gift, isTrial } = input;
  const recipients = [...new Set(input.recipients ?? [])];
  const now = new Date();
  await db.transaction(async (tx) => {
    await lockUserScope(tx, PUBLISH_LOCK, product);
    const existing = await tx.select({ id: announcements.id }).from(announcements).where(eq(announcements.id, id)).limit(1);
    if (existing.length > 0) {
      return;
    }
    const plannedEnd = input.endsAt === null ? null : new Date(input.endsAt);
    const endsAt = isTrial ? new Date(now.getTime() + TRIAL_DURATION_MS) : plannedEnd;
    if (!isTrial) {
      await assertTrialPassed(tx, input);
    }
    if (endsAt !== null && endsAt <= now) {
      throw badRequest('结束时间已经过了');
    }
    if (input.recipients === null && isAgentAuthor(author)) {
      await assertPublisherQuota(tx, author, gift !== null, now);
    }
    const storage = env.avatarStorage;
    if (!isMediaOwned(media, storage === null ? null : mediaBaseUrl(storage, product))) {
      throw badRequest('视频和图片要先传到这台服务器');
    }
    if (type === 'feature' && input.recipients === null && minVersion !== null) {
      const live = await tx
        .select({ id: announcements.id, minVersion: announcements.minVersion })
        .from(announcements)
        .where(
          and(
            eq(announcements.product, product),
            eq(announcements.type, 'feature'),
            eq(announcements.audience, 'all'),
            isLive(now),
          ),
        );
      // 按版本大小比，不按字符串比：1.8 和 1.8.0 是同一个版本
      const duplicate = live.find((row) => row.minVersion !== null && compareVersions(row.minVersion, minVersion) === 0);
      if (duplicate !== undefined) {
        throw announcementFeatureExists(duplicate.id);
      }
    }
    await tx.insert(announcements).values({
      id,
      product,
      type,
      texts,
      media,
      action,
      gift,
      minVersion,
      audience: input.recipients === null ? 'all' : 'users',
      isTrial,
      endsAt,
      createdAt: now,
      createdBy: author,
    });
    if (recipients.length > 0) {
      await tx.insert(announcementRecipients).values(recipients.map((userId) => ({ announcementId: id, userId })));
    }
    console.log(JSON.stringify({ event: 'announcement_published', id, product, type, recipientCount: recipients.length, isTrial, author }));
  });
  return getAdminAnnouncement(id);
}

/** 停用一条公告，马上不再弹；可重复调用。已经弹出来的弹层收不回来，但礼物从这时起不能再领 */
export async function stopAnnouncement(id: string, author: string): Promise<AdminAnnouncementDTO> {
  await db
    .update(announcements)
    .set({ stoppedAt: new Date(), stoppedBy: author })
    .where(and(eq(announcements.id, id), isNull(announcements.stoppedAt)));
  return getAdminAnnouncement(id);
}

/** 给几条公告配上统计 */
async function toAdminDTOs(rows: readonly AnnouncementRow[]): Promise<AdminAnnouncementDTO[]> {
  const ids = rows.map((row) => row.id);
  if (ids.length === 0) {
    return [];
  }
  const [receiptStats, recipientStats] = await Promise.all([
    db
      .select({
        id: announcementReceipts.announcementId,
        shown: count(),
        primary: sql<number>`count(*) filter (where ${announcementReceipts.action} = 'primary')`.mapWith(Number),
        acknowledge: sql<number>`count(*) filter (where ${announcementReceipts.action} = 'acknowledge')`.mapWith(Number),
        swipe: sql<number>`count(*) filter (where ${announcementReceipts.action} = 'swipe')`.mapWith(Number),
        dismiss: sql<number>`count(*) filter (where ${announcementReceipts.action} = 'dismiss')`.mapWith(Number),
        claimed: count(announcementReceipts.claimedAt),
      })
      .from(announcementReceipts)
      .where(inArray(announcementReceipts.announcementId, ids))
      .groupBy(announcementReceipts.announcementId),
    db
      .select({ id: announcementRecipients.announcementId, total: count() })
      .from(announcementRecipients)
      .where(inArray(announcementRecipients.announcementId, ids))
      .groupBy(announcementRecipients.announcementId),
  ]);
  return rows.map((row) => {
    const stats = receiptStats.find((item) => item.id === row.id);
    return {
      ...contentOf(row),
      id: row.id,
      seq: row.seq,
      product: row.product,
      type: row.type,
      minVersion: row.minVersion,
      audience: row.audience,
      recipientCount: recipientStats.find((item) => item.id === row.id)?.total ?? 0,
      createdAt: row.createdAt.toISOString(),
      isByAgent: isAgentAuthor(row.createdBy),
      isTrial: row.isTrial,
      endsAt: row.endsAt?.toISOString() ?? null,
      stoppedAt: row.stoppedAt?.toISOString() ?? null,
      stats: {
        shown: stats?.shown ?? 0,
        primary: stats?.primary ?? 0,
        acknowledge: stats?.acknowledge ?? 0,
        swipe: stats?.swipe ?? 0,
        dismiss: stats?.dismiss ?? 0,
        claimed: stats?.claimed ?? 0,
        guestShown: row.guestShownCount,
        guestPrimary: row.guestPrimaryCount,
        guestAcknowledge: row.guestAcknowledgeCount,
        guestSwipe: row.guestSwipeCount,
        guestDismiss: row.guestDismissCount,
      },
    };
  });
}

/** 取一条公告和它的统计；没有时抛 404 */
export async function getAdminAnnouncement(id: string): Promise<AdminAnnouncementDTO> {
  const rows = await db.select().from(announcements).where(eq(announcements.id, id)).limit(1);
  const item = (await toAdminDTOs(rows))[0];
  if (item === undefined) {
    throw notFound('没有这条公告');
  }
  return item;
}

/** 管理端列表，新的在前；多取一条判断还有没有下一页 */
export async function listAdminAnnouncements(
  product: ProductCode,
  limit: number,
  before: number | undefined,
): Promise<IPage<AdminAnnouncementDTO>> {
  const rows = await db
    .select()
    .from(announcements)
    .where(and(eq(announcements.product, product), before === undefined ? undefined : lt(announcements.seq, before)))
    .orderBy(desc(announcements.seq))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => row.seq);
  return { items: await toAdminDTOs(page.items), nextBefore: page.nextBefore };
}

/**
 * 管理端：谁看了、点了什么，最近看到的在前。
 *
 * @param isUnseen true 时改为列出点名发给了、但还没看到的人
 */
export async function listReceipts(
  id: string,
  isUnseen: boolean,
  limit: number,
  before: number | undefined,
): Promise<IPage<AnnouncementReceiptDTO>> {
  if (isUnseen) {
    const rows = await db
      .select({ seq: announcementRecipients.seq, userId: announcementRecipients.userId })
      .from(announcementRecipients)
      .leftJoin(
        announcementReceipts,
        and(
          eq(announcementReceipts.announcementId, announcementRecipients.announcementId),
          eq(announcementReceipts.userId, announcementRecipients.userId),
        ),
      )
      .where(
        and(
          eq(announcementRecipients.announcementId, id),
          isNull(announcementReceipts.userId),
          before === undefined ? undefined : lt(announcementRecipients.seq, before),
        ),
      )
      .orderBy(desc(announcementRecipients.seq))
      .limit(limit + 1);
    const page = toPage(rows, limit, (row) => row.seq);
    return {
      items: page.items.map((row) => ({ ...row, shownAt: null, action: null, actionAt: null, claimedAt: null, appVersion: null })),
      nextBefore: page.nextBefore,
    };
  }
  const rows = await db
    .select()
    .from(announcementReceipts)
    .where(
      and(eq(announcementReceipts.announcementId, id), before === undefined ? undefined : lt(announcementReceipts.seq, before)),
    )
    .orderBy(desc(announcementReceipts.seq))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => row.seq);
  return {
    items: page.items.map((row) => ({
      seq: row.seq,
      userId: row.userId,
      shownAt: row.shownAt.toISOString(),
      action: row.action,
      actionAt: row.actionAt?.toISOString() ?? null,
      claimedAt: row.claimedAt?.toISOString() ?? null,
      appVersion: row.appVersion,
    })),
    nextBefore: page.nextBefore,
  };
}
