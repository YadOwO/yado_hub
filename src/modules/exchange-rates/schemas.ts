/**
 * 汇率接口的 Zod 契约，以及校验上游数据（Frankfurter、另一台 hub）用的 schema。
 *
 * 汇率一律是「1 单位基准货币（USD）= 多少该货币」的十进制字符串，不用 JSON number，避免浮点数来回转换走样。
 */
import { z } from '@hono/zod-openapi';

/** 汇率表的基准货币：目前只提供以 USD 为基准的一张表 */
export const EXCHANGE_RATE_BASE = 'USD' as const;

/** 十进制字符串的格式：不带符号、不用科学计数法，例如 32.986、1、0.0012 */
export const RATE_STRING_PATTERN = /^(0|[1-9]\d*)(\.\d+)?$/;

/** 货币代码的格式：ISO 4217 的三个大写字母 */
export const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

/** 数据日期，YYYY-MM-DD */
const RateDateSchema = z.iso.date();

/** 一张以 USD 为基准的汇率表（不含 hub 取到它的时刻），存库与对外返回共用 */
export const ExchangeRateTableSchema = z.object({
  date: RateDateSchema.openapi({ description: '数据日期：表里各汇率的日期中最新的那个', example: '2026-12-08' }),
  base: z.literal(EXCHANGE_RATE_BASE).openapi({ description: '基准货币，固定为 USD', example: 'USD' }),
  rates: z.record(z.string().regex(CURRENCY_CODE_PATTERN), z.string().regex(RATE_STRING_PATTERN)).openapi({
    description:
      '货币代码 → 1 USD 等于多少该货币，十进制字符串；含 "USD": "1"。只有 ISO 4217 法币，不含加密货币、贵金属与 SDR',
    example: { USD: '1', EUR: '0.9246', CNY: '6.6797', TWD: '32.986' },
  }),
});

/** GET /v1/exchange-rates/latest 的响应：最新一张汇率表加上 hub 取到它的时刻 */
export const ExchangeRatesSchema = ExchangeRateTableSchema.extend({
  updatedAt: z.string().openapi({ description: 'hub 取到这张表的时刻，ISO 8601', example: '2026-12-08T06:00:12.345Z' }),
}).openapi('ExchangeRates');

/**
 * Frankfurter v2 `GET /v2/rates?base=USD` 返回数组里的一行。只校验用得到的字段，多出来的字段忽略；
 * 不合格的行由解析函数逐行跳过，不让一行坏数据毁掉整张表。
 */
export const FrankfurterRowSchema = z.object({
  date: RateDateSchema,
  base: z.literal(EXCHANGE_RATE_BASE),
  quote: z.string(),
  rate: z.number().positive().finite(),
});

/**
 * 另一台 hub 的汇率接口响应（备用来源）。外层结构必须对，单个汇率不合格时由解析函数跳过，
 * 所以这里汇率的值先当 unknown 收下。
 */
export const MirrorPayloadSchema = z.object({
  date: RateDateSchema,
  base: z.literal(EXCHANGE_RATE_BASE),
  rates: z.record(z.string(), z.unknown()),
});

/** 一张以 USD 为基准的汇率表（不含取到的时刻） */
export type ExchangeRateTableDTO = z.infer<typeof ExchangeRateTableSchema>;

/** 对外返回的最新汇率表 */
export type ExchangeRatesDTO = z.infer<typeof ExchangeRatesSchema>;
