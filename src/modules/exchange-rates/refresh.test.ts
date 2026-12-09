import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { refreshIfStale, STALE_AFTER_MS, startRefreshScheduler, type IRefreshDeps } from './refresh.js';
import { ExchangeRateSourceError, type IFetchedRateTable } from './sources.js';

/** 测试里的「现在」 */
const NOW = new Date('2026-12-08T12:00:00.000Z');

/** 取到的一张表 */
const FETCHED: IFetchedRateTable = {
  table: { date: '2026-12-08', base: 'USD', rates: { USD: '1', EUR: '0.9246' } },
  source: 'frankfurter',
};

/** 记录调用的假依赖 */
function fakeDeps(options: {
  latestFetchedAt: Date | null | Error;
  fetchTable?: () => Promise<IFetchedRateTable>;
  saveTable?: () => Promise<void>;
}): { calls: string[]; saved: Array<{ fetched: IFetchedRateTable; fetchedAt: Date }>; deps: IRefreshDeps } {
  const calls: string[] = [];
  const saved: Array<{ fetched: IFetchedRateTable; fetchedAt: Date }> = [];
  return {
    calls,
    saved,
    deps: {
      latestFetchedAt: () => {
        calls.push('latestFetchedAt');
        const { latestFetchedAt } = options;
        return latestFetchedAt instanceof Error ? Promise.reject(latestFetchedAt) : Promise.resolve(latestFetchedAt);
      },
      fetchTable: () => {
        calls.push('fetchTable');
        return options.fetchTable?.() ?? Promise.resolve(FETCHED);
      },
      saveTable: (fetched, fetchedAt) => {
        calls.push('saveTable');
        saved.push({ fetched, fetchedAt });
        return options.saveTable?.() ?? Promise.resolve();
      },
      now: () => NOW,
    },
  };
}

describe('refreshIfStale', () => {
  beforeEach(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });
  afterEach(() => {
    mock.restoreAll();
  });

  it('最近一次取到不到 12 小时：不取', async () => {
    const { calls, deps } = fakeDeps({ latestFetchedAt: new Date(NOW.getTime() - STALE_AFTER_MS + 60_000) });
    assert.equal(await refreshIfStale(deps), 'fresh');
    assert.deepEqual(calls, ['latestFetchedAt']);
  });

  it('最近一次取到已满 12 小时：取一张新表，按当前时刻存', async () => {
    const { calls, saved, deps } = fakeDeps({ latestFetchedAt: new Date(NOW.getTime() - STALE_AFTER_MS) });
    assert.equal(await refreshIfStale(deps), 'refreshed');
    assert.deepEqual(calls, ['latestFetchedAt', 'fetchTable', 'saveTable']);
    assert.deepEqual(saved, [{ fetched: FETCHED, fetchedAt: NOW }]);
  });

  it('库里一张都没有：取', async () => {
    const { calls, deps } = fakeDeps({ latestFetchedAt: null });
    assert.equal(await refreshIfStale(deps), 'refreshed');
    assert.deepEqual(calls, ['latestFetchedAt', 'fetchTable', 'saveTable']);
  });

  it('取表失败：不抛错、不写库，记一条带原因的日志', async () => {
    const errorLog = mock.method(console, 'error', () => undefined);
    const { calls, deps } = fakeDeps({
      latestFetchedAt: null,
      fetchTable: () => Promise.reject(new ExchangeRateSourceError('http_503')),
    });
    assert.equal(await refreshIfStale(deps), 'failed');
    assert.deepEqual(calls, ['latestFetchedAt', 'fetchTable']);
    const logged = errorLog.mock.calls.map((call) => String(call.arguments[0])).join('\n');
    assert.ok(logged.includes('"event":"exchange_rates_refresh_failed"'));
    assert.ok(logged.includes('"step":"fetch"'));
    assert.ok(logged.includes('"reason":"http_503"'));
  });

  it('读库或写库失败：不抛错，日志标明是哪一步', async () => {
    const errorLog = mock.method(console, 'error', () => undefined);
    const readFailure = fakeDeps({ latestFetchedAt: new Error('connect ECONNREFUSED') });
    assert.equal(await refreshIfStale(readFailure.deps), 'failed');
    assert.deepEqual(readFailure.calls, ['latestFetchedAt']);

    const writeFailure = fakeDeps({ latestFetchedAt: null, saveTable: () => Promise.reject(new Error('boom')) });
    assert.equal(await refreshIfStale(writeFailure.deps), 'failed');

    const steps = errorLog.mock.calls.map((call) => String(call.arguments[0]));
    assert.ok(steps[0]?.includes('"step":"read"'));
    assert.ok(steps[1]?.includes('"step":"save"'));
  });
});

describe('startRefreshScheduler', () => {
  beforeEach(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  /** 让排队的微任务（假依赖的 Promise）跑完 */
  async function flush(): Promise<void> {
    for (let index = 0; index < 5; index += 1) {
      await Promise.resolve();
    }
  }

  it('启动时不检查，等初始延迟后检查一次，之后每个间隔检查一次', async () => {
    const { calls, deps } = fakeDeps({ latestFetchedAt: NOW });
    const stop = startRefreshScheduler(deps, { initialDelayMs: 1_000, intervalMs: 10_000 });
    try {
      assert.deepEqual(calls, []);
      mock.timers.tick(1_000);
      await flush();
      assert.deepEqual(calls, ['latestFetchedAt']);
      mock.timers.tick(10_000);
      await flush();
      mock.timers.tick(10_000);
      await flush();
      assert.equal(calls.length, 3);
    } finally {
      stop();
    }
  });

  it('上一次还没跑完时跳过这一轮，不叠着跑', async () => {
    /** 让取表一直挂着，直到测试放行 */
    let releaseFetch: () => void = () => undefined;
    const { calls, deps } = fakeDeps({
      latestFetchedAt: null,
      fetchTable: () =>
        new Promise((resolve) => {
          releaseFetch = () => resolve(FETCHED);
        }),
    });
    const stop = startRefreshScheduler(deps, { initialDelayMs: 1_000, intervalMs: 10_000 });
    try {
      mock.timers.tick(1_000);
      await flush();
      mock.timers.tick(10_000);
      await flush();
      assert.deepEqual(calls, ['latestFetchedAt', 'fetchTable']);
      releaseFetch();
      await flush();
      assert.deepEqual(calls, ['latestFetchedAt', 'fetchTable', 'saveTable']);
      mock.timers.tick(10_000);
      await flush();
      assert.equal(calls.filter((call) => call === 'latestFetchedAt').length, 2);
    } finally {
      stop();
    }
  });

  it('检查失败后隔 retryDelayMs 重试，不等下一个间隔', async () => {
    const { calls, deps } = fakeDeps({
      latestFetchedAt: null,
      fetchTable: () => Promise.reject(new ExchangeRateSourceError('http_503')),
    });
    const stop = startRefreshScheduler(deps, { initialDelayMs: 1_000, intervalMs: 10_000, retryDelayMs: 3_000 });
    try {
      mock.timers.tick(1_000);
      await flush();
      assert.equal(calls.filter((call) => call === 'latestFetchedAt').length, 1);
      mock.timers.tick(3_000);
      await flush();
      assert.equal(calls.filter((call) => call === 'latestFetchedAt').length, 2);
    } finally {
      stop();
    }
  });

  it('检查成功时不安排重试', async () => {
    const { calls, deps } = fakeDeps({ latestFetchedAt: NOW });
    const stop = startRefreshScheduler(deps, { initialDelayMs: 1_000, intervalMs: 10_000, retryDelayMs: 3_000 });
    try {
      mock.timers.tick(1_000);
      await flush();
      mock.timers.tick(3_000);
      await flush();
      assert.equal(calls.filter((call) => call === 'latestFetchedAt').length, 1);
    } finally {
      stop();
    }
  });

  it('检查失败后停止：不再重试', async () => {
    const { calls, deps } = fakeDeps({
      latestFetchedAt: null,
      fetchTable: () => Promise.reject(new ExchangeRateSourceError('http_503')),
    });
    const stop = startRefreshScheduler(deps, { initialDelayMs: 1_000, intervalMs: 10_000, retryDelayMs: 3_000 });
    try {
      mock.timers.tick(1_000);
      await flush();
      stop();
      mock.timers.tick(100_000);
      await flush();
      assert.equal(calls.filter((call) => call === 'latestFetchedAt').length, 1);
    } finally {
      stop();
    }
  });

  it('停止后不再检查', async () => {
    const { calls, deps } = fakeDeps({ latestFetchedAt: NOW });
    const stop = startRefreshScheduler(deps, { initialDelayMs: 1_000, intervalMs: 10_000 });
    stop();
    mock.timers.tick(100_000);
    await flush();
    assert.deepEqual(calls, []);
  });
});
