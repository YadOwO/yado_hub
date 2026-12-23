/**
 * 公告的读写测试：发给谁、只弹给能看的人、事件统计、领礼物、停用、注销删除，以及公开接口不带登录、管理接口拦住非管理员。
 *
 * 要一个专门用来测试的空 Postgres：设 TEST_DATABASE_URL 才运行，没设时整组跳过。
 * 测试会先执行全部迁移，**不要指向 dev 或线上的库**。点数服务用本机的假服务代替。每个用例用新的 ID，不清表。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';

/** 测试库地址；没设时跳过 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? '';
/** 是否跳过 */
const shouldSkip = testDatabaseUrl === '';

/** 假的点数服务收到的请求 */
const gifts: Array<{ url: string; body: unknown }> = [];
/** 假的点数服务：照单入账 */
const pointsService = createServer((request, response) => {
  let raw = '';
  request.on('data', (chunk: Buffer) => (raw += chunk.toString()));
  request.on('end', () => {
    gifts.push({ url: request.url ?? '', body: JSON.parse(raw) });
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ isDuplicate: false, points: 60, pointsExpiresAt: null, membershipDays: 0, membershipPoints: 0, membershipPointsExpiresAt: null, membershipExpiresAt: null, balance: 160 }));
  });
});
await new Promise<void>((resolve) => pointsService.listen(0, '127.0.0.1', resolve));
const address = pointsService.address();
const port = typeof address === 'object' && address !== null ? address.port : 0;

process.env.DATABASE_URL = shouldSkip ? 'postgres://unused:unused@127.0.0.1:1/unused' : testDatabaseUrl;
process.env.LOGTO_ISSUER = 'https://accounts.example.invalid/oidc';
process.env.LOGTO_AUDIENCE = 'https://api.yado1225.top/hub';
process.env.ACCOUNT_DELETION_SERVICES = `yado-ai=http://127.0.0.1:${port}`;
process.env.ACCOUNT_DELETION_TOKENS = `yado-ai:${'x'.repeat(32)}`;

const { migrate } = await import('drizzle-orm/postgres-js/migrator');
const { db, closeDb } = await import('../../db/index.js');
const { AppError } = await import('../../shared/errors.js');
const { markUserDeleted } = await import('../../shared/deleted-users.js');
const { default: app } = await import('../../app.js');
const service = await import('./service.js');

/** 发一条公告，默认发给所有人的通知；每个用例用不同的最低版本隔开，互相看不到 */
function publish(overrides: Partial<Parameters<typeof service.publishAnnouncement>[0]>) {
  return service.publishAnnouncement(
    {
      id: randomUUID(), product: 'yadoa', type: 'notice', minVersion: null, endsAt: null, recipients: null,
      texts: { 'zh-Hans': { title: '标题', body: '正文' } }, media: null, action: null, gift: null, ...overrides,
    },
    'admin',
  );
}
/** 送 60 点的礼物，新账号也能领 */
const gift = { points: 60, pointsValidDays: 30, membershipDays: 0, allowsNewAccounts: true };
/** 判断错误的状态码 */
const hasStatus = (status: number) => (error: unknown) => error instanceof AppError && error.status === status;
/** 用户能看到的公告 ID；各用例测完就停用自己发的公告，免得互相影响 */
const seenBy = async (userId: string): Promise<string[]> =>
  (await service.listUserAnnouncements(userId, 'yadoa', '9999.0', 'zh-Hans')).map((item) => item.id);
/** 没登录能看到的公告 ID */
const seenByGuest = async (): Promise<string[]> =>
  (await service.listGuestAnnouncements('yadoa', '9999.0', 'zh-Hans')).map((item) => item.id);

after(async () => {
  pointsService.close();
  await closeDb();
});

describe('公告（连数据库）', { skip: shouldSkip ? '没设 TEST_DATABASE_URL' : false }, () => {
  before(async () => {
    await migrate(db, { migrationsFolder: 'drizzle', migrationsSchema: 'yado_hub', migrationsTable: '__drizzle_migrations' });
  });

  it('点名发送：只有名单里的人看得到，没登录的看不到；停用后都看不到', async () => {
    const [target, other] = [randomUUID(), randomUUID()];
    const { id, recipientCount } = await publish({ recipients: [target, target] });
    assert.equal(recipientCount, 1);
    assert.ok((await seenBy(target)).includes(id));
    assert.ok(!(await seenBy(other)).includes(id));
    assert.ok(!(await seenByGuest()).includes(id));
    await assert.rejects(service.recordUserEvent(other, 'yadoa', id, { event: 'shown', version: '1.8' }), hasStatus(404));
    await service.stopAnnouncement(id, 'admin');
    assert.ok(!(await seenBy(target)).includes(id));
  });

  it('同一个 ID 重发不会多一条，也不改内容', async () => {
    const first = await publish({ recipients: [randomUUID()] });
    const again = await publish({ id: first.id, recipients: [randomUUID()], texts: { 'zh-Hans': { title: '改过', body: '正文' } } });
    assert.equal(again.seq, first.seq);
    assert.equal(again.texts['zh-Hans'].title, '标题');
  });

  it('同一最低版本只能有一条生效中的新功能，停用旧的才能发新的', async () => {
    const minVersion = `${1000 + Math.floor(Math.random() * 8000)}.1`;
    const first = await publish({ type: 'feature', minVersion });
    await assert.rejects(publish({ type: 'feature', minVersion }), hasStatus(409));
    await assert.rejects(publish({ type: 'feature', minVersion: `${minVersion}.0` }), hasStatus(409));
    await service.stopAnnouncement(first.id, 'admin');
    const second = await publish({ type: 'feature', minVersion });
    await service.stopAnnouncement(second.id, 'admin');
  });

  it('结束时间过了的发不出去；视频不是自己传的发不出去', async () => {
    await assert.rejects(publish({ endsAt: '2020-01-01T00:00:00.000Z' }), hasStatus(400));
    const clip = { videoUrl: 'https://evil.example/a.mp4', imageUrl: 'https://evil.example/a.png' };
    await assert.rejects(publish({ media: { 'zh-Hans': { light: clip, dark: null } } }), hasStatus(400));
  });

  it('事件：登录用户按人记、点了什么以最后一次为准；没登录只加总数', async () => {
    const userId = randomUUID();
    const { id } = await publish({});
    await service.recordUserEvent(userId, 'yadoa', id, { event: 'shown', version: '1.8' });
    await service.recordUserEvent(userId, 'yadoa', id, { event: 'dismiss', version: '1.8' });
    await service.recordUserEvent(userId, 'yadoa', id, { event: 'primary', version: '1.8' });
    await service.recordGuestEvent('yadoa', id, 'shown');
    await service.recordGuestEvent('yadoa', id, 'shown');
    await service.recordGuestEvent('yadoa', id, 'dismiss');
    const { stats } = await service.getAdminAnnouncement(id);
    assert.deepEqual(stats, { shown: 1, primary: 1, dismiss: 0, claimed: 0, guestShown: 2, guestPrimary: 0, guestDismiss: 1 });
    const page = await service.listReceipts(id, false, 10, undefined);
    assert.equal(page.items[0]?.userId, userId);
    assert.equal(page.items[0]?.action, 'primary');
    await service.stopAnnouncement(id, 'admin');
  });

  it('领礼物：入账后不再弹，再领返回结果；停用后没领过的不能领', async () => {
    const [userId, late] = [randomUUID(), randomUUID()];
    const { id } = await publish({ type: 'gift', gift, recipients: [userId, late] });
    assert.ok((await seenBy(userId)).includes(id));
    assert.equal((await service.claimAnnouncementGift(userId, 'yadoa', id, '1.8')).points, 60);
    assert.equal(gifts.at(-1)?.url, `/internal/v1/users/${userId}/gifts`);
    assert.ok(!(await seenBy(userId)).includes(id));
    await service.stopAnnouncement(id, 'admin');
    assert.equal((await service.claimAnnouncementGift(userId, 'yadoa', id, '1.8')).points, 60);
    await assert.rejects(service.claimAnnouncementGift(late, 'yadoa', id, '1.8'), hasStatus(409));
    assert.equal((await service.getAdminAnnouncement(id)).stats.claimed, 1);
    assert.deepEqual((await service.listReceipts(id, true, 10, undefined)).items.map((item) => item.userId), [late]);
  });

  it('只给老账号的礼物：没登录的看不到，查不到注册时间的账号看不到也领不了', async () => {
    const userId = randomUUID();
    const { id } = await publish({ type: 'gift', gift: { ...gift, allowsNewAccounts: false } });
    assert.ok(!(await seenByGuest()).includes(id));
    assert.ok(!(await seenBy(userId)).includes(id));
    await assert.rejects(service.claimAnnouncementGift(userId, 'yadoa', id, '1.8'), hasStatus(409));
    await service.stopAnnouncement(id, 'admin');
  });

  it('注销：记录和名单里的他都删掉，之后不能再写回来', async () => {
    const userId = randomUUID();
    const { id } = await publish({ recipients: [userId] });
    await service.recordUserEvent(userId, 'yadoa', id, { event: 'shown', version: '1.8' });
    await markUserDeleted(userId);
    assert.equal(await service.deleteUserAnnouncementRecords(userId), 2);
    const { id: open } = await publish({});
    await assert.rejects(service.recordUserEvent(userId, 'yadoa', open, { event: 'shown', version: '1.8' }), hasStatus(403));
    await service.stopAnnouncement(open, 'admin');
  });

  it('接口：公开的不用登录，我的、领取、管理端都要登录', async () => {
    const query = 'version=1.8&language=zh-Hans';
    assert.equal((await app.request(`/v1/announcements/yadoa?${query}`)).status, 200);
    assert.equal((await app.request('/v1/announcements/yadoa?version=abc&language=zh-Hans')).status, 400);
    const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"event":"shown","version":"1.8"}' };
    assert.equal((await app.request(`/v1/announcements/yadoa/${randomUUID()}/guest-events`, post)).status, 204);
    for (const [path, init] of [
      [`/v1/announcements/yadoa/mine?${query}`, {}],
      [`/v1/announcements/yadoa/${randomUUID()}/events`, post],
      [`/v1/announcements/yadoa/${randomUUID()}/claim`, post],
      ['/v1/admin/announcements?product=yadoa', {}],
      ['/v1/admin/announcements', post],
      ['/v1/admin/announcements/media?product=yadoa', post],
      ['/v1/admin/announcements/resolve-users', post],
      [`/v1/admin/announcements/${randomUUID()}/stop`, post],
      [`/v1/admin/announcements/${randomUUID()}/receipts`, {}],
    ] as const) {
      assert.equal((await app.request(path, init)).status, 401, path);
    }
  });
});
