/**
 * 汇率接口，挂在 /v1/exchange-rates 下。
 *
 * 公开接口，不挂 requireAuth：没登录、只用离线模式的用户也要记外币账。返回的是 hub 定时取回的公开汇率，
 * 不含任何用户数据；不要往这个模块里加按用户读写的接口。应用层没有按 IP 的限流（现有限流都按用户），靠 nginx 按 IP 的 limit_req 与内存缓存兜底。
 */
import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';

import { exchangeRatesUnavailable } from '../../shared/errors.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import type { AppEnv } from '../../types.js';
import { ExchangeRatesSchema, type ExchangeRatesDTO } from './schemas.js';
import { readLatestExchangeRates } from './service.js';

/** 响应的缓存策略：汇率每天才变一次，允许 App 与中间缓存存 1 小时 */
export const EXCHANGE_RATES_CACHE_CONTROL = 'public, max-age=3600';

/** 取最新汇率的 OpenAPI 契约 */
const latestExchangeRatesRoute = createRoute({
  method: 'get',
  path: '/latest',
  tags: ['exchange-rates'],
  summary: '最新汇率',
  description:
    '不需要登录。返回 hub 最近取到的一张以 USD 为基准的汇率表：rates 是「1 USD = 多少该货币」的十进制字符串，含 "USD": "1"，' +
    '只有 ISO 4217 法币（不含加密货币、贵金属与 SDR）；date 是数据日期，updatedAt 是 hub 取到这张表的时刻。' +
    '数据来自 Frankfurter，hub 每 12～18 小时更新一次。hub 一张表都还没取到时返回 503 EXCHANGE_RATES_UNAVAILABLE。',
  responses: {
    200: {
      description: '最新汇率表',
      headers: z.object({
        'Cache-Control': z.string().openapi({ description: '缓存策略', example: EXCHANGE_RATES_CACHE_CONTROL }),
      }),
      content: { 'application/json': { schema: ExchangeRatesSchema } },
    },
    503: jsonError('还没取到过任何一张汇率表，code 为 EXCHANGE_RATES_UNAVAILABLE'),
  },
});

/** 汇率路由的依赖，测试时注入假的读取函数 */
export interface IExchangeRatesRouteDeps {
  /** 读最新的一张汇率表；一张都没有时返回 null */
  readLatest(): Promise<ExchangeRatesDTO | null>;
}

/** 创建汇率子应用 */
export function createExchangeRatesRoutes(deps: IExchangeRatesRouteDeps): OpenAPIHono<AppEnv> {
  const app = createApp();

  app.openapi(latestExchangeRatesRoute, async (c) => {
    const latest = await deps.readLatest();
    if (latest === null) {
      throw exchangeRatesUnavailable();
    }
    c.header('Cache-Control', EXCHANGE_RATES_CACHE_CONTROL);
    return c.json(latest, 200);
  });

  return app;
}

/** 接上数据库的汇率子应用 */
export default createExchangeRatesRoutes({ readLatest: readLatestExchangeRates });
