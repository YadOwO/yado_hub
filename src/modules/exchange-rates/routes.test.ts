import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ExchangeRatesDTO } from './schemas.js';

// routes.js 会间接加载 config/env.ts，它在导入时就校验环境变量，所以必须先设好再动态导入。
// DATABASE_URL 是假地址：postgres.js 第一次查询才会连接，这里读汇率都换成了假函数，不会碰数据库。
process.env.DATABASE_URL = 'postgres://yado:yado@127.0.0.1:1/yado';
process.env.LOGTO_ISSUER = 'https://accounts.example.test/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.example.test/hub';
process.env.AUTH_DEV_BYPASS = 'false';
process.env.NODE_ENV = 'test';
// 留空的可选配置不能让服务起不来
process.env.EXCHANGE_RATES_MIRROR_URL = '';

const { createExchangeRatesRoutes, EXCHANGE_RATES_CACHE_CONTROL } = await import('./routes.js');
const { createApp } = await import('../../shared/openapi.js');
const { handleError } = await import('../../shared/errors.js');

/** 库里的最新一张表 */
const LATEST: ExchangeRatesDTO = {
  date: '2026-12-08',
  base: 'USD',
  rates: { CNY: '6.6797', EUR: '0.9246', TWD: '32.986', USD: '1', XOF: '604.25' },
  updatedAt: '2026-12-08T06:00:12.345Z',
};

/** 和 app.ts 一样挂载：统一错误处理 + /v1/exchange-rates，读汇率换成假函数 */
function buildApp(latest: ExchangeRatesDTO | null): ReturnType<typeof createApp> {
  const app = createApp();
  app.onError(handleError);
  app.route('/v1/exchange-rates', createExchangeRatesRoutes({ readLatest: () => Promise.resolve(latest) }));
  return app;
}

describe('GET /v1/exchange-rates/latest', () => {
  it('不带 Authorization 也返回 200，响应与契约一致，带缓存头', async () => {
    const response = await buildApp(LATEST).request('/v1/exchange-rates/latest');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), EXCHANGE_RATES_CACHE_CONTROL);
    assert.equal(EXCHANGE_RATES_CACHE_CONTROL, 'public, max-age=3600');
    const body: unknown = await response.json();
    assert.deepEqual(body, LATEST);
  });

  it('汇率是字符串，不是 JSON number', async () => {
    const response = await buildApp(LATEST).request('/v1/exchange-rates/latest');
    const text = await response.text();
    assert.ok(text.includes('"TWD":"32.986"'));
    assert.ok(text.includes('"USD":"1"'));
  });

  it('一张表都没有：503 EXCHANGE_RATES_UNAVAILABLE，标准错误结构，不带缓存头', async () => {
    const response = await buildApp(null).request('/v1/exchange-rates/latest');
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), null);
    const body: unknown = await response.json();
    assert.ok(typeof body === 'object' && body !== null);
    assert.equal('code' in body ? body.code : undefined, 'EXCHANGE_RATES_UNAVAILABLE');
    assert.equal('message' in body ? typeof body.message : undefined, 'string');
  });

  it('OpenAPI 文档里有这个接口，且不要求鉴权', () => {
    const app = buildApp(LATEST);
    const document = app.getOpenAPIDocument({ openapi: '3.0.0', info: { title: 'test', version: '0' } });
    const operation = document.paths?.['/v1/exchange-rates/latest']?.get;
    assert.ok(operation !== undefined);
    assert.equal(operation.security, undefined);
    assert.ok(operation.responses['200'] !== undefined);
    assert.ok(operation.responses['503'] !== undefined);
  });
});
