import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

import { pushBark } from './bark.js';

describe('pushBark', () => {
  /** 假 Bark 服务收到的请求 */
  let received: { url: string | undefined; body: unknown }[] = [];
  /** 假 Bark 服务返回的状态码 */
  let status = 200;
  let baseUrl = '';
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      received.push({ url: request.url, body: JSON.parse(text) });
      response.writeHead(status).end('{}');
    });
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    received = [];
    status = 200;
  });
  after(() => {
    server.close();
  });

  it('设备 Key 只在请求体里，地址末尾的斜杠不会重复', async () => {
    const isSent = await pushBark(
      { deviceKey: 'key123', server: `${baseUrl}/` },
      { title: '芽豆账本有新反馈', body: '点开看看', url: 'https://console.example/feedback?server=us' },
    );
    assert.equal(isSent, true);
    assert.deepEqual(received, [
      {
        url: '/push',
        body: {
          device_key: 'key123',
          title: '芽豆账本有新反馈',
          body: '点开看看',
          url: 'https://console.example/feedback?server=us',
          group: '芽豆反馈',
        },
      },
    ]);
  });

  it('服务报错或连不上时返回 false，不抛错', async () => {
    status = 500;
    assert.equal(await pushBark({ deviceKey: 'k', server: baseUrl }, { title: 't', body: 'b' }), false);
    assert.equal(await pushBark({ deviceKey: 'k', server: 'http://127.0.0.1:1' }, { title: 't', body: 'b' }), false);
  });
});
