import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { format } from 'node:util';

import { DrizzleQueryError } from 'drizzle-orm';
import { Hono } from 'hono';

import { ErrorCode, handleError } from './errors.js';

describe('handleError', () => {
  it('数据库错误只记 SQL 和错误码，不记查询参数和底层错误的细节', async (t) => {
    const consoleError = t.mock.method(console, 'error', () => {});
    const query = 'insert into t values ($1, $2)';
    const app = new Hono();
    app.onError(handleError);
    app.get('/fail', () => {
      throw new DrizzleQueryError(
        query,
        ['用户写的正文', Uint8Array.from([201, 202, 203])],
        Object.assign(new Error('原因里的细节'), { code: '53100' }),
      );
    });

    const response = await app.request('/fail');

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { code: ErrorCode.Internal, message: '服务内部错误' });

    const logged = consoleError.mock.calls.map((call) => format(...call.arguments)).join('\n');
    assert.ok(logged.includes('53100'));
    assert.ok(logged.includes(query));
    assert.ok(!logged.includes('用户写的正文'));
    assert.ok(!logged.includes('201,202,203'));
    assert.ok(!logged.includes('原因里的细节'));
  });
});
