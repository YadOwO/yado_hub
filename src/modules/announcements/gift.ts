/**
 * 公告礼物：判断账号能不能领，并让 yado_ai 入账。不依赖数据库与环境变量，可单独测试。
 */
import { z } from '@hono/zod-openapi';

import type { IDownstreamService } from '../../config/account-deletion.js';
import type { ProductCode } from '../../config/products.js';
import { errorName, giftClaimFailed } from '../../shared/errors.js';
import { requestInternalUserEndpoint } from '../../shared/internal-service.js';
import type { ILogtoManagementClient } from '../../shared/logto-management.js';
import { GiftClaimResultSchema, type AnnouncementContent, type GiftClaimResult } from './schemas.js';

/** 发点数、开会员的下游服务名，对应 ACCOUNT_DELETION_SERVICES 里的一项 */
export const GIFT_SERVICE_NAME = 'yado-ai';

/** 等点数服务入账的最长时间（毫秒） */
const GIFT_TIMEOUT_MS = 10_000;

/** 最多记住多少个账号的注册时间 */
const CREATED_AT_CACHE_SIZE = 5_000;

/** 取公告列表时等注册时间的最长时间（毫秒）；App 取公告 5 秒超时，要留出余量 */
export const LIST_AGE_LOOKUP_TIMEOUT_MS = 2_000;

/** 礼物 */
export type Gift = NonNullable<AnnouncementContent['gift']>;

/**
 * 查账号的注册时间，查到过的记在内存里（注册时间不会变）。
 *
 * @returns 查询函数；账号不存在、Logto 没记注册时间时返回 null，Logto 出错时抛 502
 */
export function createAccountAgeLookup(
  logto: Pick<ILogtoManagementClient, 'getUserSummary'>,
): (userId: string) => Promise<Date | null> {
  const cache = new Map<string, Date>();
  return async (userId) => {
    const cached = cache.get(userId);
    if (cached !== undefined) {
      return cached;
    }
    const createdAt = (await logto.getUserSummary(userId))?.createdAt ?? null;
    if (createdAt === null) {
      return null;
    }
    if (cache.size >= CREATED_AT_CACHE_SIZE) {
      cache.clear();
    }
    const value = new Date(createdAt);
    cache.set(userId, value);
    return value;
  };
}

/**
 * 把查注册时间包成一次请求内最多查一次、限时等待的函数；第一次调用时才真的去查，
 * 之后不管查到、查不到、出错还是超时都沿用同一个结果。每次请求都要新建，不能跨请求、跨用户共用。
 *
 * 超时只是不再等，不取消底层查询：它晚到的成功结果仍能被 createAccountAgeLookup 记住，下次打开就有。
 *
 * @returns 查询函数；底层查询出错或超过 timeoutMs 时抛错
 */
export function createSingleAgeLookup(
  lookup: (userId: string) => Promise<Date | null>,
  userId: string,
  timeoutMs: number,
): () => Promise<Date | null> {
  let pending: Promise<Date | null> | null = null;
  /** 查一次，最多等 timeoutMs */
  const lookupWithTimeout = async (): Promise<Date | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('查注册时间超时')), timeoutMs);
    });
    try {
      return await Promise.race([lookup(userId), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  return () => {
    pending ??= lookupWithTimeout();
    return pending;
  };
}

/**
 * 账号能不能领：礼物不给发布之后才注册的账号时，注册时间要早于发布时间；查不到注册时间按不能领算。
 *
 * 防的是看到有礼物就反复注册新账号来领。
 */
export async function isAccountEligible(
  gift: Gift,
  publishedAt: Date,
  userId: string,
  lookupCreatedAt: ((userId: string) => Promise<Date | null>) | null,
): Promise<boolean> {
  if (gift.allowsNewAccounts) {
    return true;
  }
  const createdAt = lookupCreatedAt === null ? null : await lookupCreatedAt(userId);
  return createdAt !== null && createdAt < publishedAt;
}

/**
 * 让 yado_ai 给用户入账；同一用户同一公告只入账一次，超时或失败都可以放心重试。
 *
 * @throws 502 GIFT_CLAIM_FAILED
 */
export async function deliverGift(
  service: IDownstreamService,
  userId: string,
  announcementId: string,
  product: ProductCode,
  gift: Gift,
  fetchFn: typeof fetch = fetch,
): Promise<GiftClaimResult> {
  /** 记一条失败日志并抛错；只有公告、用户与原因，不含凭证 */
  const fail = (reason: string | number): never => {
    console.error(JSON.stringify({ event: 'announcement_gift_failed', announcementId, userId, reason }));
    throw giftClaimFailed();
  };
  let status: number;
  let body: unknown;
  try {
    const response = await requestInternalUserEndpoint(service, userId, {
      method: 'POST',
      pathSuffix: '/gifts',
      body: {
        giftId: announcementId,
        product,
        points: gift.points,
        pointsValidDays: gift.pointsValidDays,
        membershipDays: gift.membershipDays,
      },
      fetch: fetchFn,
      timeoutMs: GIFT_TIMEOUT_MS,
    });
    status = response.status;
    body = await response.json();
  } catch (error) {
    return fail(errorName(error));
  }
  const result = status === 200 ? z.safeParse(GiftClaimResultSchema, body) : null;
  return result?.success === true ? result.data : fail(status);
}
