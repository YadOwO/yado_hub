/**
 * 汇率快照（yado_hub.exchange_rate_snapshots）的读写，以及把定时刷新接上配置、数据库与网络。
 *
 * 汇率是公开数据，不含任何用户信息，所以没有按用户过滤，也不需要随注销删除。
 * 最新一张表在内存里缓存一小会儿：接口不用登录、每次打开 App 都会来取，不必每次都查库。
 */
import { desc, eq, max } from 'drizzle-orm';

import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import { exchangeRateSnapshots } from '../../db/schema.js';
import { startRefreshScheduler } from './refresh.js';
import { EXCHANGE_RATE_BASE, type ExchangeRatesDTO } from './schemas.js';
import { fetchRateTable, type IFetchedRateTable } from './sources.js';

/** 最新汇率表在内存里缓存的时长（毫秒）；本进程取到新表时会立即作废缓存，这个时长只影响多实例之间的同步 */
const LATEST_CACHE_TTL_MS = 10 * 60 * 1000;

/** 内存里缓存的最新汇率表与过期时刻（毫秒时间戳）；还没有表时不缓存，每次都查库 */
let latestCache: { value: ExchangeRatesDTO; expiresAt: number } | null = null;

/** 每存一张新表加 1；查库期间存了新表时，查到的旧结果不写进缓存 */
let cacheGeneration = 0;

/** 从库里读最新的一张表：数据日期最新的那张，同一日期按取到时刻最新；一张都没有时返回 null */
export async function findLatestExchangeRates(): Promise<ExchangeRatesDTO | null> {
  const rows = await db
    .select()
    .from(exchangeRateSnapshots)
    .where(eq(exchangeRateSnapshots.base, EXCHANGE_RATE_BASE))
    .orderBy(desc(exchangeRateSnapshots.date), desc(exchangeRateSnapshots.fetchedAt))
    .limit(1);
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return { date: row.date, base: EXCHANGE_RATE_BASE, rates: row.rates, updatedAt: row.fetchedAt.toISOString() };
}

/** 读最新的一张表，优先用内存缓存；一张都没有时返回 null */
export async function readLatestExchangeRates(): Promise<ExchangeRatesDTO | null> {
  const now = Date.now();
  if (latestCache !== null && latestCache.expiresAt > now) {
    return latestCache.value;
  }
  const generation = cacheGeneration;
  const latest = await findLatestExchangeRates();
  if (generation === cacheGeneration) {
    latestCache = latest === null ? null : { value: latest, expiresAt: now + LATEST_CACHE_TTL_MS };
  }
  return latest;
}

/** 库里最近一次成功取到汇率表的时刻；一张都没有时返回 null */
export async function findLatestFetchedAt(): Promise<Date | null> {
  const rows = await db
    .select({ fetchedAt: max(exchangeRateSnapshots.fetchedAt) })
    .from(exchangeRateSnapshots)
    .where(eq(exchangeRateSnapshots.base, EXCHANGE_RATE_BASE));
  return rows[0]?.fetchedAt ?? null;
}

/**
 * 存一张取到的表：同一（基准货币, 数据日期）已有时覆盖汇率、来源与取到的时刻，保留其他日期的历史。
 * 存好后作废内存缓存，下一次请求读到的就是新表。
 */
export async function saveExchangeRates(fetched: IFetchedRateTable, fetchedAt: Date): Promise<void> {
  const { table, source } = fetched;
  await db
    .insert(exchangeRateSnapshots)
    .values({ base: table.base, date: table.date, rates: table.rates, source, fetchedAt })
    .onConflictDoUpdate({
      target: [exchangeRateSnapshots.base, exchangeRateSnapshots.date],
      set: { rates: table.rates, source, fetchedAt },
    });
  cacheGeneration += 1;
  latestCache = null;
}

/**
 * 启动汇率表的定时刷新（见 refresh.ts），供启动入口调用。备用来源取 EXCHANGE_RATES_MIRROR_URL。
 *
 * @returns 停止函数，进程退出时调用
 */
export function startExchangeRatesRefresh(): () => void {
  return startRefreshScheduler({
    latestFetchedAt: findLatestFetchedAt,
    fetchTable: () => fetchRateTable(env.EXCHANGE_RATES_MIRROR_URL),
    saveTable: saveExchangeRates,
  });
}
