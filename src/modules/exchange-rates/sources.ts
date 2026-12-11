/**
 * 取汇率表：先直接取 Frankfurter，失败时再取备用来源（另一台 hub 的汇率接口），两边的数据都校验、过滤成同一种表。
 *
 * Frankfurter v2 免费、允许商用、不要求署名。不要换成 open.er-api.com（条款禁止转发数据）或 fawazahmed0。
 * 本文件不依赖数据库与环境变量，备用地址与 fetch 由调用方传入，方便单独测试。
 */
import type { ExchangeRateSource } from '../../db/schema.js';
import { errorName } from '../../shared/errors.js';
import {
  CURRENCY_CODE_PATTERN,
  EXCHANGE_RATE_BASE,
  FrankfurterRowSchema,
  MirrorPayloadSchema,
  RATE_STRING_PATTERN,
  type ExchangeRateTableDTO,
} from './schemas.js';

/** Frankfurter v2 以 USD 为基准的全部汇率；每行带自己的日期，含加密货币与贵金属，要过滤 */
export const FRANKFURTER_RATES_URL = 'https://api.frankfurter.dev/v2/rates?base=USD';

/**
 * 取一次汇率表的超时（毫秒）。后台定时任务在取，不影响任何请求；给慢网络留足时间，
 * 但广州服务器连不上境外站点时也不要挂太久才切到备用来源。
 */
export const EXCHANGE_RATES_FETCH_TIMEOUT_MS = 15_000;

/** 一张表至少要有这么多种货币（含 USD）才收下；Frankfurter 正常有 150 多种法币，少太多说明数据源出了问题 */
export const MIN_CURRENCY_COUNT = 100;

/** 一张表必须有的货币：芽豆账本用户最常用的几种，缺任何一种都不收 */
export const CORE_CURRENCY_CODES: readonly string[] = ['EUR', 'CNY', 'JPY', 'GBP', 'TWD', 'HKD'];

/** Node 的 ICU 认得的 ISO 4217 货币代码；不在里面的（加密货币、CNH、GGP 这类非 ISO 代码）一律不要 */
const SUPPORTED_CURRENCY_CODES: ReadonlySet<string> = new Set(Intl.supportedValuesOf('currency'));

/**
 * ISO 4217 里不是法币的 X 代码：贵金属（XAU、XAG、XPT、XPD）、SDR（XDR）、结算与债券单位、测试与「无货币」代码。
 * XOF、XAF、XPF、XCD、XCG 是真正流通的法币，不在这里。
 */
const NON_FIAT_CURRENCY_CODES: ReadonlySet<string> = new Set([
  'XAU',
  'XAG',
  'XPT',
  'XPD',
  'XDR',
  'XSU',
  'XUA',
  'XBA',
  'XBB',
  'XBC',
  'XBD',
  'XTS',
  'XXX',
]);

/** 是否是要提供的法币代码：三个大写字母、Node 认得、且不是贵金属 / SDR 这类非法币 */
export function isFiatCurrencyCode(code: string): boolean {
  return CURRENCY_CODE_PATTERN.test(code) && SUPPORTED_CURRENCY_CODES.has(code) && !NON_FIAT_CURRENCY_CODES.has(code);
}

/**
 * 取汇率表失败：HTTP 状态不对、超时、响应不合预期、货币太少或缺核心货币。
 * reason 只是一句简短的原因，不含地址，可以直接写日志。
 */
export class ExchangeRateSourceError extends Error {
  /** 写进日志的失败原因，例如 http_503、too_few_currencies */
  readonly reason: string;

  /** @param reason 简短的失败原因 */
  constructor(reason: string) {
    super(`取汇率表失败：${reason}`);
    this.name = 'ExchangeRateSourceError';
    this.reason = reason;
  }
}

/**
 * 把数字形式的汇率转成十进制字符串；不是有限正数、或者 JS 会写成科学计数法（极小或极大）时返回 null，由调用方跳过。
 * 用 String() 而不是 toFixed()：String() 给出能原样还原这个数的最短写法，不会多出二进制误差的尾数。
 */
function formatRate(rate: number): string | null {
  if (!Number.isFinite(rate) || rate <= 0) {
    return null;
  }
  const text = String(rate);
  return RATE_STRING_PATTERN.test(text) ? text : null;
}

/** 十进制字符串是否表示一个正数（全是 0 的不算） */
function isPositiveRateString(text: string): boolean {
  return RATE_STRING_PATTERN.test(text) && /[1-9]/.test(text);
}

/**
 * 两个来源共用的最后一步：补上 USD = "1"、按货币代码排好序，再检查货币够不够多、核心货币齐不齐。
 *
 * @param date 数据日期
 * @param rates 已过滤过的汇率：法币代码 → 十进制字符串
 * @throws ExchangeRateSourceError 货币太少或缺核心货币
 */
export function finalizeRateTable(date: string, rates: ReadonlyMap<string, string>): ExchangeRateTableDTO {
  const merged = new Map(rates);
  merged.set(EXCHANGE_RATE_BASE, '1');
  if (merged.size < MIN_CURRENCY_COUNT) {
    throw new ExchangeRateSourceError(`too_few_currencies_${merged.size}`);
  }
  const missing = CORE_CURRENCY_CODES.filter((code) => !merged.has(code));
  if (missing.length > 0) {
    throw new ExchangeRateSourceError(`missing_core_currencies_${missing.join('_')}`);
  }
  const sortedCodes = [...merged.keys()].sort();
  const sorted: Record<string, string> = {};
  for (const code of sortedCodes) {
    const rate = merged.get(code);
    if (rate !== undefined) {
      sorted[code] = rate;
    }
  }
  return { date, base: EXCHANGE_RATE_BASE, rates: sorted };
}

/**
 * 解析 Frankfurter v2 的响应（数组，每行一个货币，带自己的日期）。
 *
 * 逐行校验，坏行、非法币（加密货币、贵金属、SDR、非 ISO 代码）、USD 自己都跳过；同一货币出现多次时留日期最新的那行。
 * 数据日期取留下的行里最新的日期。
 *
 * @throws ExchangeRateSourceError 不是数组、一行能用的都没有、货币太少或缺核心货币
 */
export function parseFrankfurterRates(payload: unknown): ExchangeRateTableDTO {
  if (!Array.isArray(payload)) {
    throw new ExchangeRateSourceError('invalid_payload');
  }
  /** 货币代码 → 这个货币用哪一行（日期与汇率字符串） */
  const picked = new Map<string, { date: string; rate: string }>();
  for (const item of payload) {
    const parsed = FrankfurterRowSchema.safeParse(item);
    if (!parsed.success) {
      continue;
    }
    const row = parsed.data;
    if (row.quote === EXCHANGE_RATE_BASE || !isFiatCurrencyCode(row.quote)) {
      continue;
    }
    const rate = formatRate(row.rate);
    if (rate === null) {
      continue;
    }
    const existing = picked.get(row.quote);
    if (existing === undefined || existing.date < row.date) {
      picked.set(row.quote, { date: row.date, rate });
    }
  }

  let latestDate: string | null = null;
  const rates = new Map<string, string>();
  for (const [code, row] of picked) {
    rates.set(code, row.rate);
    if (latestDate === null || row.date > latestDate) {
      latestDate = row.date;
    }
  }
  if (latestDate === null) {
    throw new ExchangeRateSourceError('no_usable_rows');
  }
  return finalizeRateTable(latestDate, rates);
}

/**
 * 解析另一台 hub 的 `GET /v1/exchange-rates/latest` 响应。外层（date、base、rates）必须对；
 * 单个汇率不是合格的正数十进制字符串、或者货币不是要提供的法币时跳过，规则与 Frankfurter 一致。
 * 对方的 updatedAt 不用：本机的取到时刻由调用方记。
 *
 * @throws ExchangeRateSourceError 外层结构不对、货币太少或缺核心货币
 */
export function parseMirrorRates(payload: unknown): ExchangeRateTableDTO {
  const parsed = MirrorPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ExchangeRateSourceError('invalid_payload');
  }
  const rates = new Map<string, string>();
  for (const [code, rate] of Object.entries(parsed.data.rates)) {
    if (code === EXCHANGE_RATE_BASE || !isFiatCurrencyCode(code)) {
      continue;
    }
    if (typeof rate !== 'string' || !isPositiveRateString(rate)) {
      continue;
    }
    rates.set(code, rate);
  }
  return finalizeRateTable(parsed.data.date, rates);
}

/** 取汇率表的可选项，测试时注入假 fetch 和更短的超时 */
export interface IFetchRateTableOptions {
  /** 发请求用的 fetch，默认是全局 fetch */
  fetch?: typeof fetch;
  /** 每次请求的超时（毫秒），默认 EXCHANGE_RATES_FETCH_TIMEOUT_MS */
  timeoutMs?: number;
}

/**
 * GET 一个 JSON 地址并解析。非 2xx、超时、网络错误、JSON 解析失败都抛 ExchangeRateSourceError。
 * 无论成败都读完响应体，连接才能复用。
 */
async function fetchJson(url: string, options: IFetchRateTableOptions): Promise<unknown> {
  const fetchFn = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? EXCHANGE_RATES_FETCH_TIMEOUT_MS;
  let status: number;
  let text: string;
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    const name = errorName(error);
    throw new ExchangeRateSourceError(name === 'TimeoutError' ? 'timeout' : `network_${name}`);
  }
  if (status < 200 || status > 299) {
    throw new ExchangeRateSourceError(`http_${status}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ExchangeRateSourceError('invalid_json');
  }
}

/** 一次成功取到的汇率表与它的来源 */
export interface IFetchedRateTable {
  /** 校验、过滤后的汇率表 */
  table: ExchangeRateTableDTO;
  /** 从哪里取到的 */
  source: ExchangeRateSource;
}

/** 记一条取汇率失败的日志：只有来源与原因，不记地址 */
function logSourceFailure(source: ExchangeRateSource, error: unknown): void {
  const reason = error instanceof ExchangeRateSourceError ? error.reason : errorName(error);
  console.error(JSON.stringify({ event: 'exchange_rates_source_failed', source, reason }));
}

/**
 * 取一张汇率表：先取 Frankfurter；失败时如果配了备用地址，再取备用来源（另一台 hub）。
 *
 * 每个来源失败都记一条日志；两边都失败（或没配备用地址）时抛出最后一个来源的错误，由调用方决定怎么处理。
 *
 * @param mirrorUrl 备用来源的完整地址（EXCHANGE_RATES_MIRROR_URL）；没配时为 undefined
 * @throws ExchangeRateSourceError 所有来源都失败
 */
export async function fetchRateTable(
  mirrorUrl: string | undefined,
  options: IFetchRateTableOptions = {},
): Promise<IFetchedRateTable> {
  try {
    return { table: parseFrankfurterRates(await fetchJson(FRANKFURTER_RATES_URL, options)), source: 'frankfurter' };
  } catch (error) {
    logSourceFailure('frankfurter', error);
    if (mirrorUrl === undefined) {
      throw error;
    }
  }
  try {
    return { table: parseMirrorRates(await fetchJson(mirrorUrl, options)), source: 'mirror' };
  } catch (error) {
    logSourceFailure('mirror', error);
    throw error;
  }
}
