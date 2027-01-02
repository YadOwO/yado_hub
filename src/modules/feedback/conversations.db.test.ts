/**
 * 管理员主动发起对话、消息已读时间的测试。
 *
 * 要一个专门用来测试的空 Postgres：设 TEST_DATABASE_URL 才运行，没设时整组跳过。
 * 测试会先执行全部迁移，**不要指向 dev 或线上的库**。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import type { INewMessage } from './service.js';

/** 测试库地址；没设时跳过 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? '';
/** 是否跳过 */
const shouldSkip = testDatabaseUrl === '';

process.env.DATABASE_URL = shouldSkip ? 'postgres://unused:unused@127.0.0.1:1/unused' : testDatabaseUrl;
process.env.LOGTO_ISSUER = 'https://accounts.example.invalid/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.yado1225.top/hub';
// 空串等于没配：测试不推手机
process.env.BARK_DEVICE_KEY = '';

const { eq } = await import('drizzle-orm');
const { closeDb, db } = await import('../../db/index.js');
const { deletedUsers, feedbackMessages } = await import('../../db/schema.js');
const { migrateTestDatabase } = await import('../../db/test-migrate.js');
const { toAdminConversationDTO, toAdminMessageDTO } = await import('./dto.js');
const service = await import('./service.js');

/** 一条只有文字的消息 */
function text(content: string): INewMessage {
  return { id: randomUUID(), content, clientInfo: null, diagnostics: null, imageIds: [] };
}

/** 每个用例用一个新用户，互不影响 */
function newUser(): string {
  return `conversation-${randomUUID()}`;
}

/** 这个用户在反馈单列表里的全部单 */
async function ticketsOf(userId: string): Promise<{ status: string }[]> {
  const page = await service.listAdminTickets({ limit: 100 });
  return page.items.filter((item) => item.userId === userId).map((item) => ({ status: item.ticket.status }));
}

/** 管理端看到的每条消息的已读时间，从旧到新 */
async function readTimes(conversationId: string): Promise<(string | null)[]> {
  const page = await service.listAdminMessages(conversationId, undefined, 100);
  return page.items.map((item) => toAdminMessageDTO(item).readAt).reverse();
}

after(async () => {
  await closeDb();
});

describe('主动发起对话与已读（连数据库）', { skip: shouldSkip ? '没设 TEST_DATABASE_URL' : false }, () => {
  before(async () => {
    await migrateTestDatabase();
  });

  it('打开空对话时用户看不到变化，重复打开还是同一个', async () => {
    const userId = newUser();
    const opened = await service.openAdminConversation('yadoa', userId);
    const again = await service.openAdminConversation('yadoa', userId);
    const other = await service.openAdminConversation('yadoi', userId);

    assert.equal(again.conversation.id, opened.conversation.id);
    assert.notEqual(other.conversation.id, opened.conversation.id);
    assert.deepEqual(opened.tickets, []);
    assert.equal(toAdminConversationDTO(opened).userReadSeq, 0);
    assert.deepEqual(await ticketsOf(userId), []);
    assert.equal(await service.countUserUnread('yadoa', userId), 0);
    assert.deepEqual(await service.listUserMessages('yadoa', userId, undefined, 30), { items: [], nextBefore: null });
    assert.equal(await service.markUserRead('yadoa', userId, 10), 0);
  });

  it('同时打开两次也只建一个对话', async () => {
    const userId = newUser();
    const opened = await Promise.all([1, 2, 3].map(() => service.openAdminConversation('yadoa', userId)));
    assert.equal(new Set(opened.map((item) => item.conversation.id)).size, 1);
  });

  it('我们先发的单算已处理，用户回复后新开一单待处理', async () => {
    const userId = newUser();
    const { conversation } = await service.openAdminConversation('yadoa', userId);
    const pendingBefore = await service.countPendingTickets();
    const first = await service.sendAdminMessage(conversation.id, text('你好'));
    const second = await service.sendAdminMessage(conversation.id, text('想请教一下'));

    assert.equal(second.ticketId, first.ticketId);
    assert.equal(await service.countPendingTickets(), pendingBefore);
    const [ticket] = (await service.getAdminConversation(conversation.id)).tickets;
    assert.equal(ticket?.status, 'resolved');
    assert.notEqual(ticket?.resolvedAt, null);
    assert.equal(ticket?.lastMessageSeq, second.seq);
    assert.equal(await service.countUserUnread('yadoa', userId), 2);

    const reply = await service.sendUserMessage('yadoa', userId, text('可以'));
    assert.equal(reply.conversationId, conversation.id);
    assert.notEqual(reply.ticketId, first.ticketId);
    assert.deepEqual(await ticketsOf(userId), [{ status: 'pending' }, { status: 'resolved' }]);
  });

  it('用户已经有待处理的单时，打开的是同一个对话，消息归入那一单、不改状态', async () => {
    const userId = newUser();
    const asked = await service.sendUserMessage('yadoa', userId, text('有问题'));
    const { conversation, tickets } = await service.openAdminConversation('yadoa', userId);
    assert.equal(conversation.id, asked.conversationId);
    assert.equal(tickets.length, 1);
    const sent = await service.sendAdminMessage(conversation.id, text('在看'));
    assert.equal(sent.ticketId, asked.ticketId);
    assert.deepEqual(await ticketsOf(userId), [{ status: 'pending' }]);
  });

  it('已读时间记在这次新读到的管理员消息上，之后再上报不改', async () => {
    const userId = newUser();
    const { conversation } = await service.openAdminConversation('yadoa', userId);
    const first = await service.sendAdminMessage(conversation.id, text('一'));
    const second = await service.sendAdminMessage(conversation.id, text('二'));
    assert.deepEqual(await readTimes(conversation.id), [null, null]);

    assert.equal(await service.markUserRead('yadoa', userId, first.seq), 1);
    const [firstReadAt, secondReadAt] = await readTimes(conversation.id);
    assert.ok(firstReadAt);
    assert.equal(secondReadAt, null);
    assert.equal((await service.getAdminConversation(conversation.id)).conversation.userReadSeq, first.seq);

    // 两台设备同时上报，再加一次比现在更早的
    await Promise.all([
      service.markUserRead('yadoa', userId, second.seq),
      service.markUserRead('yadoa', userId, second.seq + 1000),
      service.markUserRead('yadoa', userId, first.seq),
    ]);
    const times = await readTimes(conversation.id);
    assert.equal(times[0], firstReadAt);
    assert.ok(times[1]);
    assert.equal(await service.countUserUnread('yadoa', userId), 0);
    assert.equal((await service.getAdminConversation(conversation.id)).conversation.userReadSeq, second.seq);

    await service.markUserRead('yadoa', userId, second.seq);
    assert.deepEqual(await readTimes(conversation.id), times);

    // 上报的序号超过了最新一条，之后发的仍然是未读
    await service.sendAdminMessage(conversation.id, text('三'));
    assert.equal(await service.countUserUnread('yadoa', userId), 1);
    assert.equal((await readTimes(conversation.id))[2], null);
  });

  it('用户自己的消息不记已读时间，也读不到别人的对话', async () => {
    const userId = newUser();
    const { conversation } = await service.openAdminConversation('yadoa', userId);
    await service.sendAdminMessage(conversation.id, text('你好'));
    const reply = await service.sendUserMessage('yadoa', userId, text('你好'));
    await service.markUserRead('yadoa', newUser(), reply.seq);
    assert.deepEqual(await readTimes(conversation.id), [null, null]);
    await service.markUserRead('yadoa', userId, reply.seq);
    const [adminReadAt, userReadAt] = await readTimes(conversation.id);
    assert.ok(adminReadAt);
    assert.equal(userReadAt, null);
  });

  it('已注销的用户不能发起；注销会删掉主动发起的对话，包括空的', async () => {
    const userId = newUser();
    const { conversation } = await service.openAdminConversation('yadoa', userId);
    await service.sendAdminMessage(conversation.id, text('你好'));
    await service.openAdminConversation('yadoi', userId);
    await db.insert(deletedUsers).values({ userId });
    assert.equal(await service.deleteUserFeedbackData(userId), 2);
    assert.equal(
      await db.$count(feedbackMessages, eq(feedbackMessages.conversationId, conversation.id)),
      0,
    );
    await assert.rejects(service.openAdminConversation('yadoa', userId), { code: 'ACCOUNT_DELETED' });
  });
});
