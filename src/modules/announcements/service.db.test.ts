/**
 * 公告的读写测试：发给谁、只弹给能看的人、事件统计、领礼物、停用、注销删除，以及公开接口不带登录、管理接口拦住非管理员。
 *
 * 要一个专门用来测试的空 Postgres：设 TEST_DATABASE_URL 才运行，没设时整组跳过。
 * 测试会先执行全部迁移，**不要指向 dev 或线上的库**。点数服务用本机的假服务代替。每个用例用新的 ID，不清表。
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
    response.end(JSON.stringify({ isDuplicate: false, points: 60, pointsExpiresAt: null, membershipDays: 0, membershipExpiresAt: null, balance: 160 }));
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
/** 管理员账号 */
const adminId = `admin-${randomUUID()}`;
process.env.ADMIN_USER_IDS = adminId;
/** 试发时收公告的账号，不是管理员 */
const trialUserId = `trial-${randomUUID()}`;
process.env.ANNOUNCEMENT_TRIAL_USER_IDS = trialUserId;
/** 代发公告的凭证：测额度的和测其他的分开，互不占用 */
const publisherTokens = { quota: 'quota-token', other: 'other-token' };
/** agentd 的凭证，不能拿来代发 */
const machineToken = 'machine-token';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
/** 每次运行用新名字，测试库重复用时不会被上次的额度影响 */
const runId = randomUUID().slice(0, 8);
process.env.ANNOUNCEMENT_PUBLISHER_TOKENS = `quota-${runId}:${sha256(publisherTokens.quota)},other-${runId}:${sha256(publisherTokens.other)}`;
process.env.AGENT_MACHINE_TOKENS = `m5-mac:${sha256(machineToken)}`;

const { db, closeDb } = await import('../../db/index.js');
const { migrateTestDatabase } = await import('../../db/test-migrate.js');
const { AppError } = await import('../../shared/errors.js');
const { markUserDeleted } = await import('../../shared/deleted-users.js');
const { default: app } = await import('../../app.js');
const service = await import('./service.js');
const { deleteDraft, listDrafts, saveDraft } = await import('./drafts.js');

/** 发一条公告，默认发给所有人的通知；没写 trialId 时先试发一条一样的。每个用例用不同的最低版本隔开，互相看不到 */
async function publish(overrides: Partial<Parameters<typeof service.publishAnnouncement>[0]>) {
  const input = {
    id: randomUUID(), product: 'yadoa' as const, type: 'notice' as const, minVersion: null, endsAt: null, recipients: null, isTrial: false,
    trialId: null, texts: { 'zh-Hans': { title: '标题', body: '正文' } }, media: null, action: null, gift: null, ...overrides,
  };
  if (overrides.trialId === undefined && !input.isTrial) {
    const trial = await service.publishAnnouncement({ ...input, id: randomUUID(), recipients: [randomUUID()], isTrial: true }, 'admin');
    input.trialId = trial.id;
  }
  return service.publishAnnouncement(input, 'admin');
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
    await migrateTestDatabase();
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

  it('正式发布前要先试发：没试发、试发后改了内容、拿正式的冒充试发都不行；改名单、版本、结束时间不用重新试发', async () => {
    const isTrialRequired = (error: unknown) => error instanceof AppError && error.code === 'ANNOUNCEMENT_TRIAL_REQUIRED';
    const texts = { 'zh-Hans': { title: '标题', body: '正文' }, en: { title: 'Title', body: null } };
    const trial = await publish({ texts, isTrial: true, recipients: [randomUUID()] });
    assert.ok(trial.isTrial && trial.endsAt !== null);
    await assert.rejects(publish({ texts, trialId: null }), isTrialRequired);
    await assert.rejects(publish({ texts, trialId: randomUUID() }), isTrialRequired);
    for (const changed of [
      { texts: { ...texts, en: { title: 'Title!', body: null } } }, { texts: { 'zh-Hans': texts['zh-Hans'] } },
      { type: 'greeting' as const }, { type: 'greeting' as const, gift }, { action: { kind: 'page' as const, page: 'budget' } },
    ]) {
      await assert.rejects(publish({ texts, ...changed, trialId: trial.id }), isTrialRequired, JSON.stringify(changed));
    }
    await service.stopAnnouncement(trial.id, 'admin');
    const real = await publish({ texts, trialId: trial.id, recipients: [randomUUID()], minVersion: '1.8', endsAt: new Date(Date.now() + 3_600_000).toISOString() });
    assert.equal(real.isTrial, false);
    await assert.rejects(publish({ texts, trialId: real.id }), isTrialRequired);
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
    assert.deepEqual(stats, {
      shown: 1, primary: 1, acknowledge: 0, swipe: 0, dismiss: 0, claimed: 0,
      guestShown: 2, guestPrimary: 0, guestAcknowledge: 0, guestSwipe: 0, guestDismiss: 1,
    });
    const page = await service.listReceipts(id, false, 10, undefined);
    assert.equal(page.items[0]?.userId, userId);
    assert.equal(page.items[0]?.action, 'primary');
    await service.stopAnnouncement(id, 'admin');
  });

  it('关掉分三种记：点「知道了」、划掉、老版本报的分不清', async () => {
    const { id } = await publish({});
    const closings = ['acknowledge', 'swipe', 'swipe', 'dismiss'] as const;
    for (const event of closings) {
      const userId = randomUUID();
      await service.recordUserEvent(userId, 'yadoa', id, { event: 'shown', version: '1.10' });
      await service.recordUserEvent(userId, 'yadoa', id, { event, version: '1.10' });
      await service.recordGuestEvent('yadoa', id, event);
    }
    const { stats } = await service.getAdminAnnouncement(id);
    assert.deepEqual(stats, {
      shown: 4, primary: 0, acknowledge: 1, swipe: 2, dismiss: 1, claimed: 0,
      guestShown: 0, guestPrimary: 0, guestAcknowledge: 1, guestSwipe: 2, guestDismiss: 1,
    });
    const page = await service.listReceipts(id, false, 10, undefined);
    assert.deepEqual(page.items.map((item) => item.action), [...closings].reverse());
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

  /** 用代发凭证调接口 */
  const asPublisher = (token: string, path: string, body?: unknown) =>
    app.request(`/v1/announcement-publisher${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** 代发的请求体，默认是发给所有人的通知 */
  const draft = (overrides: object = {}) => ({
    id: randomUUID(), product: 'yadoa', type: 'notice', minVersion: null, endsAt: null, isTrial: false,
    texts: { 'zh-Hans': { title: '标题', body: '正文' } }, media: null, action: null, gift: null, ...overrides,
  });
  /** 先试发一条一样的，再返回能正式发的请求体 */
  const tried = async (token: string, overrides: object = {}) => {
    const body = draft(overrides);
    const trial = await asPublisher(token, '', { ...body, id: randomUUID(), isTrial: true });
    assert.equal(trial.status, 200);
    return { ...body, trialId: ((await trial.json()) as { id: string }).id };
  };
  /** 代发能送的礼物 */
  const agentGift = { points: 60, pointsValidDays: 30, membershipDays: 7, allowsNewAccounts: false };
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

  it('代发：没凭证、agentd 的凭证都不行；代发的凭证也进不了管理端和 agentd 接口', async () => {
    const id = randomUUID();
    for (const [path, body] of [['?product=yadoa', undefined], ['', draft()], ['/media?product=yadoa', {}], [`/${id}`, undefined], [`/${id}/stop`, {}]] as const) {
      assert.equal((await asPublisher('', path, body)).status, 401, path);
      assert.equal((await asPublisher(machineToken, path, body)).status, 401, path);
    }
    const headers = { Authorization: `Bearer ${publisherTokens.other}` };
    for (const path of ['/v1/agents/check', '/v1/admin/announcements?product=yadoa', `/v1/admin/announcements/${id}/receipts`, '/v1/announcements/yadoa/mine?version=1.8&language=zh-Hans']) {
      assert.equal((await app.request(path, { headers })).status, 401, path);
    }
  });

  it('草稿：agent 能存能改，不受礼物上限限制；用户改过的要带上看到的那一版才能改，发布过之后不能再存；没有管理员登录进不了管理端的草稿', async () => {
    const id = randomUUID();
    const content = {
      product: 'yadoa', type: 'greeting', targets: ['cn', 'us'], texts: { 'zh-Hans': { title: '', body: null } }, media: null,
      action: null, gift: { points: 500, pointsValidDays: 30, membershipDays: 90, allowsNewAccounts: true }, minVersion: null, endsAt: null, trialIds: {},
    } as const;
    const find = async () => (await listDrafts('yadoa')).find((item) => item.id === id);
    assert.equal((await asPublisher(publisherTokens.other, `/drafts/${id.toUpperCase()}`, content)).status, 200);
    assert.equal((await asPublisher(publisherTokens.other, `/drafts/${id}`, { ...content, type: 'gift' })).status, 200);
    assert.deepEqual([(await find())?.type, (await find())?.isByAgent, (await find())?.gift?.points], ['gift', true, 500]);
    const list = (await (await asPublisher(publisherTokens.other, '/drafts?product=yadoa')).json()) as { items: { id: string }[] };
    assert.ok(list.items.some((item) => item.id === id));
    await saveDraft(id, { ...content, targets: ['cn'], texts: { 'zh-Hans': { title: '用户改的', body: null } } }, adminId);
    assert.equal((await asPublisher(publisherTokens.other, `/drafts/${id}`, content)).status, 409);
    assert.equal((await find())?.texts['zh-Hans']?.title, '用户改的');
    assert.equal((await find())?.isByAgent, true);
    // 看过之后用户又改了一次，旧的那一版不算数
    const stale = (await find())?.updatedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveDraft(id, { ...content, targets: ['cn'], texts: { 'zh-Hans': { title: '用户又改的', body: null } } }, adminId);
    assert.equal((await asPublisher(publisherTokens.other, `/drafts/${id}`, { ...content, seenUpdatedAt: stale })).status, 409);
    assert.equal((await find())?.texts['zh-Hans']?.title, '用户又改的');
    const seen = { ...content, texts: { 'zh-Hans': { title: 'agent 再改的', body: null } }, seenUpdatedAt: (await find())?.updatedAt };
    assert.equal((await asPublisher(publisherTokens.other, `/drafts/${id}`, seen)).status, 200);
    assert.equal((await find())?.texts['zh-Hans']?.title, 'agent 再改的');
    await publish({ id, recipients: [randomUUID()] });
    await deleteDraft(id);
    await deleteDraft(id);
    assert.equal(await find(), undefined);
    assert.equal((await asPublisher(publisherTokens.other, `/drafts/${id}`, content)).status, 409);
    for (const path of [`/drafts/${id}`, `/drafts/${id}/delete`]) {
      const response = await app.request(`/v1/admin/announcements${path}`, { method: 'POST', headers: { Authorization: `Bearer ${publisherTokens.other}` } });
      assert.equal(response.status, 401, path);
    }
    assert.equal((await asPublisher('', '/drafts?product=yadoa')).status, 401);
  });

  it('草稿改成直接代发：发出去后草稿自动删掉，试发不删', async () => {
    const body = await tried(publisherTokens.other);
    const content = { product: 'yadoa', type: 'notice', targets: ['us'], texts: body.texts, media: null, action: null, gift: null, minVersion: null, endsAt: null };
    const has = async () => (await listDrafts('yadoa')).some((item) => item.id === body.id);
    assert.equal((await asPublisher(publisherTokens.other, `/drafts/${body.id}`, content)).status, 200);
    const trialId = randomUUID();
    assert.equal((await asPublisher(publisherTokens.other, '', { ...body, id: trialId, isTrial: true })).status, 200);
    assert.ok(await has());
    assert.equal((await asPublisher(publisherTokens.other, '', body)).status, 200);
    assert.ok(!(await has()));
    await service.stopAnnouncement(body.id, 'admin');
    await service.stopAnnouncement(trialId, 'admin');
  });

  it('代发试发：只有配好的试发账号收得到，管理员也收不到；能看总数、能停用，标明是 agent 发的', async () => {
    const body = draft({ isTrial: true, type: 'gift', gift: agentGift });
    const sent = await asPublisher(publisherTokens.other, '', body);
    assert.equal(sent.status, 200);
    const item = (await sent.json()) as { audience: string; recipientCount: number; isByAgent: boolean };
    assert.deepEqual([item.audience, item.recipientCount, item.isByAgent], ['users', 1, true]);
    assert.equal((await asPublisher(publisherTokens.other, '', draft())).status, 409, '没试发过不能代发给所有人');
    assert.ok(!(await seenByGuest()).includes(body.id));
    assert.ok(!(await seenBy(adminId)).includes(body.id));
    const { items } = await service.listReceipts(body.id, true, 10, undefined);
    assert.deepEqual(items.map((row) => row.userId), [trialUserId]);
    const raw = await (await asPublisher(publisherTokens.other, `/${body.id}`)).text();
    assert.ok(!raw.includes(trialUserId), '不能返回用户 ID');
    assert.equal((await asPublisher(publisherTokens.other, `/${body.id}/stop`, {})).status, 200);
    assert.notEqual((await service.getAdminAnnouncement(body.id)).stoppedAt, null);
    const { id } = await publish({});
    assert.equal((await service.getAdminAnnouncement(id)).isByAgent, false);
    assert.equal((await asPublisher(publisherTokens.other, `/${id}/stop`, {})).status, 200);
  });

  it('代发的礼物有上限，发给所有人的要有结束时间；带 recipients 也不会点名', async () => {
    for (const wrong of [
      { gift: { ...agentGift, points: 101 }, endsAt: inDays(7) },
      { gift: { ...agentGift, membershipDays: 32 }, endsAt: inDays(7) },
      { gift: { ...agentGift, allowsNewAccounts: true }, endsAt: inDays(7) },
      { gift: agentGift, endsAt: null },
      { gift: agentGift, endsAt: inDays(40) },
      { gift: { ...agentGift, points: 101 }, isTrial: true },
    ]) {
      assert.equal((await asPublisher(publisherTokens.other, '', draft({ type: 'gift', ...wrong }))).status, 400, JSON.stringify(wrong));
    }
    const target = randomUUID();
    const body = draft({ isTrial: true, recipients: [target] });
    assert.equal((await asPublisher(publisherTokens.other, '', body)).status, 200);
    assert.ok(!(await seenBy(target)).includes(body.id));
    await service.stopAnnouncement(body.id, 'admin');
  });

  it('代发额度：24 小时给所有人最多 3 条、带礼物 1 条；重发同一条和试发不占额度，停用不退额度', async () => {
    const send = async (overrides: object = {}) => {
      const body = 'isTrial' in overrides ? draft(overrides) : await tried(publisherTokens.quota, overrides);
      const { status } = await asPublisher(publisherTokens.quota, '', body);
      if (status === 200) {
        await service.stopAnnouncement(body.id, 'admin');
      }
      return { body, status };
    };
    const first = await send({ type: 'gift', gift: agentGift, endsAt: inDays(7) });
    assert.equal(first.status, 200);
    assert.equal((await send({ type: 'gift', gift: agentGift, endsAt: inDays(7) })).status, 429);
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 429);
    assert.equal((await asPublisher(publisherTokens.quota, '', first.body)).status, 200);
    assert.equal((await send({ isTrial: true })).status, 200);
  });
});
