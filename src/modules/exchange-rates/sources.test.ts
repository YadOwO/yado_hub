import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import {
  CORE_CURRENCY_CODES,
  ExchangeRateSourceError,
  FRANKFURTER_RATES_URL,
  fetchRateTable,
  isFiatCurrencyCode,
  MIN_CURRENCY_COUNT,
  parseFrankfurterRates,
  parseMirrorRates,
} from './sources.js';

/** Frankfurter v2 的一行 */
interface IFrankfurterRow {
  date: string;
  base: string;
  quote: string;
  rate: number;
}

/** 测试用的法币：Node 认得的全部货币里去掉 USD 与非法币，共 150 多种 */
const FIAT_CODES: readonly string[] = Intl.supportedValuesOf('currency').filter(
  (code) => code !== 'USD' && isFiatCurrencyCode(code),
);

/** 照 Frankfurter 真实响应造的非法币行：加密货币、贵金属、SDR、非 ISO 代码 */
const NON_FIAT_ROWS: readonly IFrankfurterRow[] = [
  { date: '2026-12-07', base: 'USD', quote: 'BTC', rate: 0.0000105 },
  { date: '2026-12-07', base: 'USD', quote: 'ETH', rate: 0.00031 },
  { date: '2026-12-07', base: 'USD', quote: 'AAVE', rate: 0.011725 },
  { date: '2026-12-07', base: 'USD', quote: 'USDT', rate: 1.0002 },
  { date: '2026-12-08', base: 'USD', quote: 'XAU', rate: 0.00026621 },
  { date: '2026-12-08', base: 'USD', quote: 'XAG', rate: 0.022171 },
  { date: '2026-12-08', base: 'USD', quote: 'XPT', rate: 0.00072848 },
  { date: '2026-12-08', base: 'USD', quote: 'XPD', rate: 0.0010345 },
  { date: '2026-12-08', base: 'USD', quote: 'XDR', rate: 0.74746 },
  { date: '2026-12-08', base: 'USD', quote: 'CNH', rate: 6.66 },
  { date: '2026-12-08', base: 'USD', quote: 'GGP', rate: 0.76932 },
];

/** 造一份 Frankfurter 响应：给定的法币各一行（汇率按序号递增，日期前半 12-07、后半 12-08），再加上非法币和 USD 自己 */
function frankfurterRows(codes: readonly string[] = FIAT_CODES): IFrankfurterRow[] {
  const rows: IFrankfurterRow[] = codes.map((quote, index) => ({
    date: index < codes.length / 2 ? '2026-12-07' : '2026-12-08',
    base: 'USD',
    quote,
    rate: 1 + index / 1000,
  }));
  rows.push({ date: '2026-12-08', base: 'USD', quote: 'USD', rate: 1 });
  return [...rows, ...NON_FIAT_ROWS];
}

/** 造一份合法的另一台 hub 的响应 */
function mirrorPayload(): { date: string; base: string; rates: Record<string, string>; updatedAt: string } {
  const rates: Record<string, string> = { USD: '1' };
  for (const code of FIAT_CODES) {
    rates[code] = '1.5';
  }
  return { date: '2026-12-08', base: 'USD', rates, updatedAt: '2026-12-08T06:00:12.345Z' };
}

/** 判断是带指定原因前缀的 ExchangeRateSourceError */
function isSourceError(reasonPrefix: string): (error: unknown) => boolean {
  return (error) => error instanceof ExchangeRateSourceError && error.reason.startsWith(reasonPrefix);
}

describe('isFiatCurrencyCode', () => {
  it('真正流通的 X 开头法币保留', () => {
    for (const code of ['XOF', 'XAF', 'XPF', 'XCD']) {
      assert.equal(isFiatCurrencyCode(code), true, code);
    }
  });

  it('贵金属、SDR、测试代码、加密货币、非 ISO 代码、小写都排除', () => {
    for (const code of ['XAU', 'XAG', 'XPT', 'XPD', 'XDR', 'XTS', 'XXX', 'BTC', 'USDT', 'CNH', 'GGP', 'eur', 'EU']) {
      assert.equal(isFiatCurrencyCode(code), false, code);
    }
  });

  it('核心货币都认得，法币总数够一张表', () => {
    for (const code of CORE_CURRENCY_CODES) {
      assert.equal(isFiatCurrencyCode(code), true, code);
    }
    assert.ok(FIAT_CODES.length + 1 >= MIN_CURRENCY_COUNT);
  });
});

describe('parseFrankfurterRates', () => {
  it('只留法币，USD 为 "1"，汇率都是十进制字符串，按代码排序', () => {
    const table = parseFrankfurterRates(frankfurterRows());
    assert.equal(table.base, 'USD');
    assert.equal(table.rates.USD, '1');
    for (const row of NON_FIAT_ROWS) {
      assert.equal(row.quote in table.rates, false, row.quote);
    }
    assert.equal(Object.keys(table.rates).length, FIAT_CODES.length + 1);
    for (const [code, rate] of Object.entries(table.rates)) {
      assert.equal(typeof rate, 'string', code);
      assert.match(rate, /^(0|[1-9]\d*)(\.\d+)?$/, code);
    }
    const codes = Object.keys(table.rates);
    assert.deepEqual(codes, [...codes].sort());
  });

  it('汇率原样转成最短写法的字符串，不多出浮点尾数', () => {
    const rows = frankfurterRows().map((row) =>
      row.quote === 'TWD' ? { ...row, rate: 32.986 } : row.quote === 'EUR' ? { ...row, rate: 0.1 + 0.2 } : row,
    );
    const table = parseFrankfurterRates(rows);
    assert.equal(table.rates.TWD, '32.986');
    // 0.1 + 0.2 本身就是 0.30000000000000004，原样保留，不做四舍五入
    assert.equal(table.rates.EUR, '0.30000000000000004');
  });

  it('XOF、XAF、XPF、XCD 保留', () => {
    const table = parseFrankfurterRates(frankfurterRows());
    for (const code of ['XOF', 'XAF', 'XPF', 'XCD']) {
      assert.ok(code in table.rates, code);
    }
  });

  it('数据日期取各行里最新的日期', () => {
    assert.equal(parseFrankfurterRates(frankfurterRows()).date, '2026-12-08');
    const allOld = frankfurterRows().map((row) => ({ ...row, date: '2026-12-04' }));
    assert.equal(parseFrankfurterRates(allOld).date, '2026-12-04');
  });

  it('只有非法币的行是最新日期时不算：数据日期只看留下的法币行', () => {
    const rows = frankfurterRows().map((row) =>
      isFiatCurrencyCode(row.quote) ? { ...row, date: '2026-12-07' } : { ...row, date: '2026-12-08' },
    );
    assert.equal(parseFrankfurterRates(rows).date, '2026-12-07');
  });

  it('坏行跳过，不影响整张表', () => {
    const badRows: unknown[] = [
      null,
      'EUR',
      { date: '2026-12-08', base: 'USD', quote: 'EUR' },
      { date: '2026-12-08', base: 'USD', quote: 'AUD', rate: '1.5' },
      { date: '2026-12-08', base: 'USD', quote: 'CAD', rate: 0 },
      { date: '2026-12-08', base: 'USD', quote: 'CHF', rate: -1 },
      { date: '2026-12-08', base: 'EUR', quote: 'NZD', rate: 1.7 },
      { date: 'today', base: 'USD', quote: 'SGD', rate: 1.3 },
      // 科学计数法写出来的极小值不收
      { date: '2026-12-08', base: 'USD', quote: 'KWD', rate: 1e-9 },
    ];
    const codes = FIAT_CODES.filter((code) => !['AUD', 'CAD', 'CHF', 'NZD', 'SGD', 'KWD'].includes(code));
    const table = parseFrankfurterRates([...frankfurterRows(codes), ...badRows]);
    for (const code of ['AUD', 'CAD', 'CHF', 'NZD', 'SGD', 'KWD']) {
      assert.equal(code in table.rates, false, code);
    }
    assert.equal(table.rates.EUR !== undefined, true);
  });

  it('同一货币出现多次时取日期最新的那行', () => {
    const rows = [
      ...frankfurterRows(FIAT_CODES.filter((code) => code !== 'JPY')),
      { date: '2026-12-08', base: 'USD', quote: 'JPY', rate: 160.6 },
      { date: '2026-12-05', base: 'USD', quote: 'JPY', rate: 150 },
    ];
    assert.equal(parseFrankfurterRates(rows).rates.JPY, '160.6');
  });

  it('不是数组：拒收', () => {
    for (const payload of [null, {}, 'oops', { rates: {} }]) {
      assert.throws(() => parseFrankfurterRates(payload), isSourceError('invalid_payload'));
    }
  });

  it('一行能用的都没有：拒收', () => {
    assert.throws(() => parseFrankfurterRates([...NON_FIAT_ROWS]), isSourceError('no_usable_rows'));
  });

  it(`货币少于 ${MIN_CURRENCY_COUNT} 种：拒收`, () => {
    const thin = [...CORE_CURRENCY_CODES, ...FIAT_CODES.filter((code) => !CORE_CURRENCY_CODES.includes(code))].slice(
      0,
      MIN_CURRENCY_COUNT - 2,
    );
    assert.throws(() => parseFrankfurterRates(frankfurterRows(thin)), isSourceError('too_few_currencies'));
  });

  it('缺任何一种核心货币：拒收', () => {
    for (const missing of CORE_CURRENCY_CODES) {
      assert.throws(
        () => parseFrankfurterRates(frankfurterRows(FIAT_CODES.filter((code) => code !== missing))),
        isSourceError('missing_core_currencies'),
        missing,
      );
    }
  });
});

describe('parseMirrorRates', () => {
  it('合法的响应原样收下，USD 为 "1"，不带对方的 updatedAt', () => {
    const payload = mirrorPayload();
    const table = parseMirrorRates(payload);
    assert.deepEqual(table, { date: payload.date, base: 'USD', rates: table.rates });
    assert.equal(table.rates.USD, '1');
    assert.equal(table.rates.EUR, '1.5');
    assert.equal(Object.keys(table.rates).length, FIAT_CODES.length + 1);
  });

  it('单个不合格的汇率与非法币跳过', () => {
    const payload = mirrorPayload();
    payload.rates.EUR = '0.9246';
    Object.assign(payload.rates, {
      AUD: 1.5,
      CAD: '-1',
      CHF: '0',
      NZD: '1e-3',
      SGD: '',
      BTC: '0.00001',
      XAU: '0.0002',
      usd: '1',
    });
    const table = parseMirrorRates(payload);
    for (const code of ['AUD', 'CAD', 'CHF', 'NZD', 'SGD', 'BTC', 'XAU', 'usd']) {
      assert.equal(code in table.rates, false, code);
    }
    assert.equal(table.rates.EUR, '0.9246');
  });

  it('对方把 USD 写成别的值也改回 "1"', () => {
    const payload = mirrorPayload();
    payload.rates.USD = '2';
    assert.equal(parseMirrorRates(payload).rates.USD, '1');
  });

  it('外层结构不对：拒收', () => {
    const valid = mirrorPayload();
    const badPayloads: unknown[] = [
      null,
      [],
      { ...valid, base: 'EUR' },
      { ...valid, date: '2026/12/08' },
      { ...valid, rates: ['EUR'] },
      { code: 'EXCHANGE_RATES_UNAVAILABLE', message: '汇率暂不可用' },
    ];
    for (const payload of badPayloads) {
      assert.throws(() => parseMirrorRates(payload), isSourceError('invalid_payload'), JSON.stringify(payload));
    }
  });

  it('货币太少或缺核心货币：拒收', () => {
    assert.throws(
      () => parseMirrorRates({ date: '2026-12-08', base: 'USD', rates: { USD: '1', EUR: '0.9' } }),
      isSourceError('too_few_currencies'),
    );
    const payload = mirrorPayload();
    delete payload.rates.TWD;
    assert.throws(() => parseMirrorRates(payload), isSourceError('missing_core_currencies'));
  });
});

describe('fetchRateTable', () => {
  /** 本测试使用的备用地址 */
  const MIRROR_URL = 'https://hub.example.test/v1/exchange-rates/latest';

  /** 一次假 fetch 收到的请求地址 */
  let requested: string[];

  /** 造一个按地址返回固定响应的假 fetch；没配的地址当网络错误 */
  function fakeFetch(responses: Record<string, { status: number; body: unknown }>): typeof fetch {
    return (input) => {
      const url = String(input);
      requested.push(url);
      const response = responses[url];
      if (response === undefined) {
        return Promise.reject(new TypeError('fetch failed'));
      }
      const body = typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
      return Promise.resolve(new Response(body, { status: response.status }));
    };
  }

  beforeEach(() => {
    requested = [];
    mock.method(console, 'error', () => undefined);
  });
  afterEach(() => {
    mock.restoreAll();
  });

  it('Frankfurter 成功时只取它，来源为 frankfurter', async () => {
    const result = await fetchRateTable(MIRROR_URL, {
      fetch: fakeFetch({ [FRANKFURTER_RATES_URL]: { status: 200, body: frankfurterRows() } }),
    });
    assert.equal(result.source, 'frankfurter');
    assert.equal(result.table.rates.USD, '1');
    assert.deepEqual(requested, [FRANKFURTER_RATES_URL]);
  });

  it('Frankfurter 失败时改取备用来源，来源为 mirror', async () => {
    const result = await fetchRateTable(MIRROR_URL, {
      fetch: fakeFetch({ [MIRROR_URL]: { status: 200, body: mirrorPayload() } }),
    });
    assert.equal(result.source, 'mirror');
    assert.equal(result.table.date, '2026-12-08');
    assert.deepEqual(requested, [FRANKFURTER_RATES_URL, MIRROR_URL]);
  });

  it('Frankfurter 非 2xx、不是 JSON、货币太少都算失败并改取备用来源', async () => {
    const primaryFailures: Array<{ status: number; body: unknown }> = [
      { status: 503, body: 'unavailable' },
      { status: 200, body: '<html>' },
      { status: 200, body: frankfurterRows(CORE_CURRENCY_CODES) },
    ];
    for (const primary of primaryFailures) {
      requested = [];
      const result = await fetchRateTable(MIRROR_URL, {
        fetch: fakeFetch({ [FRANKFURTER_RATES_URL]: primary, [MIRROR_URL]: { status: 200, body: mirrorPayload() } }),
      });
      assert.equal(result.source, 'mirror', JSON.stringify(primary).slice(0, 40));
    }
  });

  it('没配备用地址时 Frankfurter 失败就抛错', async () => {
    await assert.rejects(
      fetchRateTable(undefined, { fetch: fakeFetch({ [FRANKFURTER_RATES_URL]: { status: 500, body: 'oops' } }) }),
      isSourceError('http_500'),
    );
    assert.deepEqual(requested, [FRANKFURTER_RATES_URL]);
  });

  it('两边都失败时抛备用来源的错误，两边各记一条日志，日志不带地址', async () => {
    const errorLog = mock.method(console, 'error', () => undefined);
    await assert.rejects(
      fetchRateTable(MIRROR_URL, { fetch: fakeFetch({ [MIRROR_URL]: { status: 503, body: { code: 'X' } } }) }),
      isSourceError('http_503'),
    );
    const logged = errorLog.mock.calls.map((call) => JSON.stringify(call.arguments));
    assert.equal(logged.length, 2);
    assert.ok(logged[0]?.includes('frankfurter'));
    assert.ok(logged[1]?.includes('mirror'));
    assert.ok(logged.every((line) => !line.includes('example.test') && !line.includes('frankfurter.dev')));
  });

  it('超时算失败', async () => {
    // 一直挂起，直到 signal 被 abort 才 reject
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    // AbortSignal.timeout 的计时器不占住事件循环，测试里要自己占住，否则进程会提前结束
    const keepAlive = setInterval(() => undefined, 1_000);
    try {
      await assert.rejects(fetchRateTable(undefined, { fetch: hangingFetch, timeoutMs: 1 }), isSourceError('timeout'));
    } finally {
      clearInterval(keepAlive);
    }
  });
});
