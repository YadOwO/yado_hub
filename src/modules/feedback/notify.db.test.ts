/**
 * 新反馈提醒的测试：什么时候推、推了什么。用本机的假 Bark 服务接收，不会推到手机。
 *
 * 要一个专门用来测试的空 Postgres：设 TEST_DATABASE_URL 才运行，没设时整组跳过。
 * 测试会先执行全部迁移，**不要指向 dev 或线上的库**。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

/** 测试库地址；没设时跳过 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? '';
/** 是否跳过 */
const shouldSkip = testDatabaseUrl === '';

/** 假 Bark 服务收到的请求体 */
const pushes: string[] = [];
/** 假 Bark 服务：一直不回应，用来确认发消息不等推送 */
const bark = createServer((request) => {
  let text = '';
  request.on('data', (chunk: Buffer) => (text += chunk.toString()));
  request.on('end', () => pushes.push(text));
});
await new Promise<void>((resolve) => bark.listen(0, '127.0.0.1', resolve));

process.env.DATABASE_URL = shouldSkip ? 'postgres://unused:unused@127.0.0.1:1/unused' : testDatabaseUrl;
process.env.LOGTO_ISSUER = 'https://accounts.example.invalid/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.yado1225.top/hub';
process.env.BARK_DEVICE_KEY = 'testkey';
process.env.BARK_SERVER = `http://127.0.0.1:${(bark.address() as AddressInfo).port}`;
process.env.FEEDBACK_NOTIFY_URL = 'https://console.example/feedback?server=us';

const { closeDb } = await import('../../db/index.js');
const { migrateTestDatabase } = await import('../../db/test-migrate.js');
const service = await import('./service.js');

/** 用户发一条消息，返回所属反馈单 ID */
async function send(userId: string, content: string, id: string = randomUUID()): Promise<string> {
  const saved = await service.sendUserMessage('yadoa', userId, {
    id,
    content,
    clientInfo: null,
    diagnostics: null,
    imageIds: [],
  });
  return saved.ticketId;
}

/** 等推送到达后数一共推了几条 */
async function pushCount(): Promise<number> {
  await sleep(150);
  return pushes.length;
}

after(async () => {
  bark.closeAllConnections();
  bark.close();
  await closeDb();
});

describe('新反馈提醒（连数据库）', { skip: shouldSkip ? '没设 TEST_DATABASE_URL' : false }, () => {
  before(async () => {
    await migrateTestDatabase();
  });

  it('新开一单推一次，连着发和重发不推，管理员回复或处理完之后再发又推', async () => {
    const userId = `notify-${randomUUID()}`;
    const firstId = randomUUID();
    const ticketId = await send(userId, '秘密正文', firstId);
    assert.equal(await pushCount(), 1);

    await send(userId, '第二条');
    await send(userId, '秘密正文', firstId);
    assert.equal(await pushCount(), 1);

    const [item] = (await service.listAdminTickets({ limit: 100 })).items.filter((row) => row.userId === userId);
    assert.ok(item);
    await service.sendAdminMessage(item.ticket.conversationId, {
      id: randomUUID(),
      content: '回复',
      clientInfo: null,
      diagnostics: null,
      imageIds: [],
    });
    assert.equal(await pushCount(), 1);
    await send(userId, '还是不行');
    assert.equal(await pushCount(), 2);

    await service.updateTicketStatus(ticketId, 'resolved');
    await send(userId, '新问题');
    assert.equal(await pushCount(), 3);

    for (const push of pushes) {
      assert.equal(push.includes(userId), false);
      assert.deepEqual(JSON.parse(push), {
        device_key: 'testkey',
        title: '芽豆账本有新反馈',
        body: '点开看看',
        url: 'https://console.example/feedback?server=us',
        group: '芽豆反馈',
      });
    }
  });
});
