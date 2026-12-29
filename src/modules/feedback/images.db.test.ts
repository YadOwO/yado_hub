/**
 * 反馈图片的读写测试：上传、随消息发出、重发、只能看自己的、清理与注销删除。
 *
 * 要一个专门用来测试的空 Postgres：设 TEST_DATABASE_URL 才运行，没设时整组跳过。
 * 测试会先执行全部迁移，**不要指向 dev 或线上的库**。接口用开发态免鉴权走一遍，每个用例用新的 ID，不清表。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

/** 测试库地址；没设时跳过 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? '';
/** 是否跳过 */
const shouldSkip = testDatabaseUrl === '';
/** 接口测试里的登录用户，同时是管理员 */
const apiUserId = `api-${randomUUID()}`;

process.env.DATABASE_URL = shouldSkip ? 'postgres://unused:unused@127.0.0.1:1/unused' : testDatabaseUrl;
process.env.LOGTO_ISSUER = 'https://accounts.example.invalid/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.yado1225.top/hub';
process.env.AUTH_DEV_BYPASS = 'true';
process.env.AUTH_DEV_USER_ID = apiUserId;
process.env.ADMIN_USER_IDS = apiUserId;
// 置空，免得开发机 .env 里配了真实 Key 时把测试消息推到管理员手机
process.env.BARK_DEVICE_KEY = '';

const { eq } = await import('drizzle-orm');
const { db, closeDb } = await import('../../db/index.js');
const { migrateTestDatabase } = await import('../../db/test-migrate.js');
const { feedbackImages } = await import('../../db/schema.js');
const { AppError } = await import('../../shared/errors.js');
const { markUserDeleted } = await import('../../shared/deleted-users.js');
const { default: app } = await import('../../app.js');
const images = await import('./images.js');
const service = await import('./service.js');

/** 最小的 JPEG 文件头，宽 3 高 5 */
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x05, 0x00, 0x03, 0x01, 0x01, 0x11, 0x00]);
/** 用户发消息附带的设备信息 */
const clientInfo = { appVersion: '1.9 (1)', osVersion: 'iOS 27.2', deviceModel: 'iPhone18,1', locale: 'zh-Hans' };
/** 判断业务错误码 */
const hasCode = (code: string) => (error: unknown) => error instanceof AppError && error.code === code;
/** 某个用户在 yadoa 里的归属 */
const ownerOf = (userId: string) => ({ product: 'yadoa' as const, userId });
/** 发一条消息 */
const send = (userId: string, imageIds: string[], content = '', id: string = randomUUID()) =>
  service.sendUserMessage('yadoa', userId, { id, content, clientInfo, diagnostics: null, imageIds });
/** 传一张图片，返回 ID */
async function upload(userId: string): Promise<string> {
  const id = randomUUID();
  await images.storeImage(ownerOf(userId), id, jpeg);
  return id;
}
/** 某张图片在库里的行；没有时是 undefined */
const rowOf = async (id: string) => (await db.select().from(feedbackImages).where(eq(feedbackImages.id, id)))[0];

after(() => closeDb());

describe('反馈图片（连数据库）', { skip: shouldSkip ? '没设 TEST_DATABASE_URL' : false }, () => {
  before(async () => {
    await migrateTestDatabase();
  });

  it('按发送时的顺序带回图片和尺寸，字节原样读出来', async () => {
    const userId = randomUUID();
    const ids = [await upload(userId), await upload(userId), await upload(userId)].reverse();
    const message = await send(userId, ids, '看图');
    assert.deepEqual(message.images, ids.map((id) => ({ id, width: 3, height: 5, isExpired: false })));
    const page = await service.listUserMessages('yadoa', userId, undefined, 30);
    assert.deepEqual(page.items[0]?.images.map((image) => image.id), ids);
    assert.deepEqual(new Uint8Array(await images.readImage(ids[0] ?? '', ownerOf(userId))), jpeg);
  });

  it('同一张图片重传、同一条消息重发都不出错，也不重复', async () => {
    const userId = randomUUID();
    const id = await upload(userId);
    await images.storeImage(ownerOf(userId), id, jpeg);
    const messageId = randomUUID();
    await send(userId, [id], '', messageId);
    // App 没收到响应：图片和消息都再来一遍
    await images.storeImage(ownerOf(userId), id, jpeg);
    const again = await send(userId, [id], '', messageId);
    assert.deepEqual(again.images.map((image) => image.id), [id]);
    assert.equal((await service.listUserMessages('yadoa', userId, undefined, 30)).items.length, 1);
  });

  it('别人的图片看不到、用不了，ID 也占不了', async () => {
    const [owner, other] = [randomUUID(), randomUUID()];
    const id = await upload(owner);
    await assert.rejects(images.readImage(id, ownerOf(other)), hasCode('NOT_FOUND'));
    await assert.rejects(images.readImage(id, { product: 'yadoi', userId: owner }), hasCode('NOT_FOUND'));
    await assert.rejects(images.storeImage(ownerOf(other), id, jpeg), hasCode('FEEDBACK_IMAGE_ID_CONFLICT'));
    await assert.rejects(send(other, [id], '借用'), hasCode('FEEDBACK_IMAGE_MISSING'));
    // 整条消息回滚，不留下半条
    assert.equal((await service.listUserMessages('yadoa', other, undefined, 30)).items.length, 0);
  });

  it('已经发过的图片不能再挂到另一条消息', async () => {
    const userId = randomUUID();
    const id = await upload(userId);
    await send(userId, [id]);
    await assert.rejects(send(userId, [id], '再发'), hasCode('FEEDBACK_IMAGE_MISSING'));
  });

  it('清理：没发出去的满一天删掉，发出去的满 180 天只清空字节', async () => {
    const userId = randomUUID();
    const [unsent, fresh, sent] = [await upload(userId), await upload(userId), await upload(userId)];
    await send(userId, [sent], '旧图');
    const now = Date.now();
    await db.update(feedbackImages).set({ createdAt: new Date(now - images.UNSENT_IMAGE_TTL_MS - 1000) }).where(eq(feedbackImages.id, unsent));
    await db.update(feedbackImages).set({ createdAt: new Date(now - images.IMAGE_RETENTION_MS - 1000) }).where(eq(feedbackImages.id, sent));
    await images.cleanUpImages(new Date(now));
    assert.equal(await rowOf(unsent), undefined);
    assert.notEqual((await rowOf(fresh))?.data, null);
    assert.equal((await rowOf(sent))?.data, null);
    const page = await service.listUserMessages('yadoa', userId, undefined, 30);
    assert.equal(page.items[0]?.images[0]?.isExpired, true);
    await assert.rejects(images.readImage(sent, ownerOf(userId)), hasCode('NOT_FOUND'));
  });

  it('注销：发出去的、没发出去的都删掉，别人的不动；注销后传不进来', async () => {
    const [userId, other] = [randomUUID(), randomUUID()];
    const [sent, unsent, others] = [await upload(userId), await upload(userId), await upload(other)];
    await send(userId, [sent]);
    await markUserDeleted(userId);
    assert.equal(await service.deleteUserFeedbackData(userId), 1);
    assert.equal(await rowOf(sent), undefined);
    assert.equal(await rowOf(unsent), undefined);
    assert.notEqual(await rowOf(others), undefined);
    await assert.rejects(upload(userId), hasCode('ACCOUNT_DELETED'));
  });

  it('接口走一遍：传图、只发图片、两端读图，不合规的拦住', async () => {
    const base = '/v1/feedback/yadoa';
    const put = (id: string, body: Uint8Array<ArrayBuffer>) =>
      app.request(`${base}/images/${id}`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body });
    const post = (body: object) =>
      app.request(`${base}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: randomUUID(), content: '', clientInfo, ...body }),
      });
    const id = randomUUID();

    assert.equal((await put(randomUUID(), Uint8Array.from([1, 2, 3]))).status, 400);
    assert.equal((await put(randomUUID(), new Uint8Array(1_048_577))).status, 413);
    // iOS 的 UUID 是大写，路径和请求体都要认
    assert.equal((await put(id.toUpperCase(), jpeg)).status, 204);

    assert.equal((await post({})).status, 400);
    assert.equal((await post({ imageIds: [id, id.toUpperCase()] })).status, 400);
    assert.equal((await post({ imageIds: Array.from({ length: 5 }, () => randomUUID()) })).status, 400);
    assert.equal((await post({ imageIds: [randomUUID()] })).status, 409);
    const sent = await post({ imageIds: [id.toUpperCase()] });
    assert.equal(sent.status, 200);
    const message: unknown = await sent.json();
    assert.ok(typeof message === 'object' && message !== null && 'content' in message && 'hasText' in message && 'images' in message);
    assert.equal(message.content, '[图片]');
    assert.equal(message.hasText, false);
    assert.deepEqual(message.images, [{ id, width: 3, height: 5, isExpired: false }]);

    for (const path of [`${base}/images/${id}`, `/v1/admin/feedback/images/${id}`]) {
      const image = await app.request(path);
      assert.equal(image.status, 200, path);
      assert.equal(image.headers.get('Content-Type'), 'image/jpeg');
      assert.equal(image.headers.get('Cache-Control'), 'private, no-store');
      assert.deepEqual(new Uint8Array(await image.arrayBuffer()), jpeg);
    }
    assert.equal((await app.request(`/v1/admin/feedback/images/${randomUUID()}`)).status, 404);

    const tickets = await (await app.request('/v1/admin/feedback/tickets')).text();
    assert.ok(tickets.includes('[图片]'));
    // 只有文字的消息和以前一样
    const textOnly: unknown = await (await post({ content: '只有字' })).json();
    assert.ok(typeof textOnly === 'object' && textOnly !== null && 'hasText' in textOnly && 'images' in textOnly);
    assert.equal(textOnly.hasText, true);
    assert.deepEqual(textOnly.images, []);
  });

  it('管理员回复带图片：用户读得到，别人读不到，重发不重复，注销一起删', async () => {
    const [userId, other] = [randomUUID(), randomUUID()];
    const { conversationId } = await send(userId, [], '怎么导出');
    const { conversationId: otherConversationId } = await send(other, [], '别人的对话');
    const base = `/v1/admin/feedback/conversations/${conversationId}`;
    const put = (conversation: string, id: string, body: Uint8Array<ArrayBuffer>) =>
      app.request(`/v1/admin/feedback/conversations/${conversation}/images/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body,
      });
    const reply = (body: object, conversation = base) =>
      app.request(`${conversation}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: randomUUID(), content: '', ...body }),
      });
    const id = randomUUID();

    assert.equal((await put(randomUUID(), id, jpeg)).status, 404);
    assert.equal((await put(conversationId, id, Uint8Array.from([1, 2, 3]))).status, 400);
    assert.equal((await put(conversationId, id, new Uint8Array(1_048_577))).status, 413);
    assert.equal((await put(conversationId, id.toUpperCase(), jpeg)).status, 204);
    assert.equal((await put(conversationId, id, jpeg)).status, 204);

    assert.equal((await reply({})).status, 400);
    assert.equal((await reply({ imageIds: [randomUUID()] })).status, 409);
    // 传给这个用户的图片，不能发到另一个人的对话里
    assert.equal((await reply({ imageIds: [id] }, `/v1/admin/feedback/conversations/${otherConversationId}`)).status, 409);

    const messageId = randomUUID();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sent = await reply({ id: messageId, imageIds: [id] });
      assert.equal(sent.status, 200);
      const message: unknown = await sent.json();
      assert.ok(typeof message === 'object' && message !== null && 'sender' in message && 'hasText' in message && 'images' in message);
      assert.equal(message.sender, 'admin');
      assert.equal(message.hasText, false);
      assert.deepEqual(message.images, [{ id, width: 3, height: 5, isExpired: false }]);
    }

    const page = await service.listUserMessages('yadoa', userId, undefined, 30);
    assert.equal(page.items.length, 2);
    assert.deepEqual(page.items[0]?.images.map((image) => image.id), [id]);
    assert.equal(await service.countUserUnread('yadoa', userId), 1);
    assert.deepEqual(new Uint8Array(await images.readImage(id, ownerOf(userId))), jpeg);
    await assert.rejects(images.readImage(id, ownerOf(other)), hasCode('NOT_FOUND'));

    await markUserDeleted(userId);
    await service.deleteUserFeedbackData(userId);
    assert.equal(await rowOf(id), undefined);
  });
});
