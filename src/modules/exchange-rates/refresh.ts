/**
 * 汇率表的定时刷新：进程启动后稍等一会儿检查一次，之后每 6 小时检查一次；
 * 最新一次成功取到的表超过 12 小时才重新取，所以正常情况下每 12～18 小时取一次。
 *
 * 只在进程内用计时器，不依赖外部调度。多个实例同时运行时会各自去取，最后按（基准货币, 数据日期）覆盖成同一行，没有坏处。
 * 刷新失败只记日志，绝不让进程崩溃；失败后约 10 分钟再试一次，不等下一个 6 小时。
 * 本文件不依赖数据库与环境变量，读库、取表、写库都由调用方通过参数传入，方便单独测试。
 */
import { errorName } from '../../shared/errors.js';
import { ExchangeRateSourceError, type IFetchedRateTable } from './sources.js';

/** 启动后等这么久再第一次检查（毫秒），不拖慢启动，也避开部署时新旧容器同时在跑的那几秒 */
export const REFRESH_INITIAL_DELAY_MS = 15_000;

/** 之后每隔这么久检查一次（毫秒） */
export const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 检查失败后隔这么久（毫秒）再试一次，不等下一个 6 小时；库里还没有表时尤其要紧，否则汇率接口要 503 好几个小时 */
export const REFRESH_RETRY_DELAY_MS = 10 * 60 * 1000;

/** 最新一次取到的表超过这么久（毫秒）才重新取；Frankfurter 每个工作日更新一次，取得再勤也没有新数据 */
export const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

/** 一次检查的结果：fresh 表还新不用取，refreshed 取到并存好了，failed 读库、取表或写库失败 */
export type RefreshOutcome = 'fresh' | 'refreshed' | 'failed';

/** 刷新要用到的依赖，由调用方接上数据库与网络 */
export interface IRefreshDeps {
  /** 库里最近一次成功取到汇率表的时刻；一张都没有时为 null */
  latestFetchedAt(): Promise<Date | null>;
  /** 取一张新的汇率表；所有来源都失败时抛错 */
  fetchTable(): Promise<IFetchedRateTable>;
  /** 存一张取到的表：同一（基准货币, 数据日期）已有时覆盖 */
  saveTable(fetched: IFetchedRateTable, fetchedAt: Date): Promise<void>;
  /** 当前时刻，默认取系统时钟；测试时注入固定值 */
  now?: () => Date;
}

/**
 * 检查一次：库里没有表、或最新一次取到的时刻已超过 STALE_AFTER_MS 时，取一张新表存起来。
 *
 * 不会抛错：任何一步失败都记一条 exchange_rates_refresh_failed 日志（哪一步、原因）并返回 failed。
 */
export async function refreshIfStale(deps: IRefreshDeps): Promise<RefreshOutcome> {
  const now = deps.now ?? ((): Date => new Date());
  /** 正在进行的步骤，失败时写进日志：read 读库，fetch 取表，save 写库 */
  let step: 'read' | 'fetch' | 'save' = 'read';
  try {
    const latest = await deps.latestFetchedAt();
    if (latest !== null && now().getTime() - latest.getTime() < STALE_AFTER_MS) {
      return 'fresh';
    }
    step = 'fetch';
    const fetched = await deps.fetchTable();
    const fetchedAt = now();
    step = 'save';
    await deps.saveTable(fetched, fetchedAt);
    console.log(
      JSON.stringify({
        event: 'exchange_rates_refreshed',
        source: fetched.source,
        date: fetched.table.date,
        currencies: Object.keys(fetched.table.rates).length,
      }),
    );
    return 'refreshed';
  } catch (error) {
    const reason = error instanceof ExchangeRateSourceError ? error.reason : errorName(error);
    console.error(JSON.stringify({ event: 'exchange_rates_refresh_failed', step, reason }));
    return 'failed';
  }
}

/** 定时器相关的可选项，测试时注入更短的间隔 */
export interface IRefreshSchedulerOptions {
  /** 启动后第一次检查前的等待（毫秒），默认 REFRESH_INITIAL_DELAY_MS */
  initialDelayMs?: number;
  /** 之后每次检查的间隔（毫秒），默认 REFRESH_INTERVAL_MS */
  intervalMs?: number;
  /** 检查失败后再试一次前的等待（毫秒），默认 REFRESH_RETRY_DELAY_MS */
  retryDelayMs?: number;
}

/**
 * 启动定时刷新：等 initialDelayMs 后检查一次，之后每 intervalMs 检查一次。上一次还没跑完时跳过这一轮，不会叠着跑。
 * 某次检查失败时，额外在 retryDelayMs 后再试一次；重试也失败就继续每隔 retryDelayMs 重试，直到成功，常规的每 intervalMs 检查不受影响。
 * 计时器都 unref，不会因为它拖住进程退出。
 *
 * @returns 停止函数：清掉计时器，之后不再检查；已经在跑的那次照常跑完
 */
export function startRefreshScheduler(deps: IRefreshDeps, options: IRefreshSchedulerOptions = {}): () => void {
  const initialDelayMs = options.initialDelayMs ?? REFRESH_INITIAL_DELAY_MS;
  const intervalMs = options.intervalMs ?? REFRESH_INTERVAL_MS;
  const retryDelayMs = options.retryDelayMs ?? REFRESH_RETRY_DELAY_MS;
  /** 是否有一次检查正在进行 */
  let isRunning = false;
  /** 是否已停止 */
  let isStopped = false;
  let interval: NodeJS.Timeout | null = null;
  /** 失败后安排的那次重试；同一时间最多一个 */
  let retry: NodeJS.Timeout | null = null;

  /** 检查失败后安排一次重试；已停止或已经安排了就不再安排 */
  function scheduleRetry(): void {
    if (isStopped || retry !== null) {
      return;
    }
    retry = setTimeout(() => {
      retry = null;
      tick();
    }, retryDelayMs);
    retry.unref();
  }

  /** 跑一次检查；refreshIfStale 本身不抛错，这里负责防止叠着跑，失败时安排重试 */
  function tick(): void {
    if (isRunning || isStopped) {
      return;
    }
    isRunning = true;
    void refreshIfStale(deps)
      .then((outcome) => {
        if (outcome === 'failed') {
          scheduleRetry();
        }
      })
      .finally(() => {
        isRunning = false;
      });
  }

  const initial = setTimeout(() => {
    tick();
    if (!isStopped) {
      interval = setInterval(tick, intervalMs);
      interval.unref();
    }
  }, initialDelayMs);
  initial.unref();

  return () => {
    isStopped = true;
    clearTimeout(initial);
    if (interval !== null) {
      clearInterval(interval);
    }
    if (retry !== null) {
      clearTimeout(retry);
      retry = null;
    }
  };
}
