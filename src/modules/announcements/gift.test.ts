import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AppError } from '../../shared/errors.js';
import { createAccountAgeLookup, createSingleAgeLookup, deliverGift, isAccountEligible } from './gift.js';
import { isMediaOwned, mediaBaseUrl, parseMediaContentType, uploadMedia, VIDEO_MAX_BYTES } from './media.js';
import { resolveUsers } from './recipients.js';
import { PublishAnnouncementSchema } from './schemas.js';

/** 不给新账号领的礼物 */
const gift = { points: 60, pointsValidDays: 30, membershipDays: 0, allowsNewAccounts: false };
/** 发布时刻 */
const publishedAt = new Date('2027-01-01T00:00:00Z');
/** 点数服务 */
const service = { name: 'yado-ai', baseUrl: 'http://yado-ai:7790', token: 'x'.repeat(32) };
/** 一个 Logto 用户 */
const user = (id: string, createdAt: string | null = null) => ({
  id, username: null, name: null, primaryEmail: `${id}@example.com`, lastSignInAt: null, createdAt,
});
/** 判断错误的状态码 */
const hasStatus = (status: number) => (error: unknown) => error instanceof AppError && error.status === status;

describe('谁能领', () => {
  it('发布前注册的能领，发布后注册的、查不到注册时间的不能；允许新账号时都能', async () => {
    const lookup = (id: string) => Promise.resolve(id === 'old' ? new Date('2026-12-01T00:00:00Z') : id === 'new' ? new Date('2027-01-02T00:00:00Z') : null);
    assert.equal(await isAccountEligible(gift, publishedAt, 'old', lookup), true);
    assert.equal(await isAccountEligible(gift, publishedAt, 'new', lookup), false);
    assert.equal(await isAccountEligible(gift, publishedAt, 'unknown', lookup), false);
    assert.equal(await isAccountEligible(gift, publishedAt, 'old', null), false);
    assert.equal(await isAccountEligible({ ...gift, allowsNewAccounts: true }, publishedAt, 'new', null), true);
  });

  it('同一个账号的注册时间只查一次 Logto', async () => {
    let calls = 0;
    const lookup = createAccountAgeLookup({
      getUserSummary: (id) => {
        calls += 1;
        return Promise.resolve(user(id, '2026-12-01T00:00:00.000Z'));
      },
    });
    await lookup('a');
    assert.equal((await lookup('a'))?.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(calls, 1);
  });

  it('一次请求内的查询：第一次用到时才查', async () => {
    let calls = 0;
    const lookupOnce = createSingleAgeLookup(() => {
      calls += 1;
      return Promise.resolve(publishedAt);
    }, 'a', 1_000);
    assert.equal(calls, 0);
    assert.equal(await lookupOnce(), publishedAt);
    assert.equal(calls, 1);
  });

  it('一次请求内的查询：出错后不再重查，每次都抛错', async () => {
    let calls = 0;
    const lookupOnce = createSingleAgeLookup(() => {
      calls += 1;
      return Promise.reject(new Error('down'));
    }, 'a', 1_000);
    await assert.rejects(lookupOnce(), /down/);
    await assert.rejects(lookupOnce(), /down/);
    assert.equal(calls, 1);
  });

  it('一次请求内的查询：没有注册时间也只查一次', async () => {
    let calls = 0;
    const lookupOnce = createSingleAgeLookup(() => {
      calls += 1;
      return Promise.resolve(null);
    }, 'a', 1_000);
    assert.equal(await lookupOnce(), null);
    assert.equal(await lookupOnce(), null);
    assert.equal(calls, 1);
  });

  it('一次请求内的查询：一直没结果时按时放弃，之后不再重查', async () => {
    let calls = 0;
    const lookupOnce = createSingleAgeLookup(() => {
      calls += 1;
      return new Promise<Date | null>(() => {});
    }, 'a', 10);
    await assert.rejects(lookupOnce(), /超时/);
    await assert.rejects(lookupOnce(), /超时/);
    assert.equal(calls, 1);
  });
});

describe('让点数服务入账', () => {
  const result = { isDuplicate: false, points: 60, pointsExpiresAt: '2027-02-01T00:00:00.000Z', membershipDays: 0, membershipPoints: 0, membershipPointsExpiresAt: null, membershipExpiresAt: null, balance: 160 };

  it('带上公告 ID 和数量，返回结果里不含内部字段', async () => {
    let sent: unknown;
    let url = '';
    const fake: typeof fetch = (input, init) => {
      url = String(input);
      sent = JSON.parse(String(init?.body));
      return Promise.resolve(Response.json(result));
    };
    const claimed = await deliverGift(service, 'user 1', 'g1', 'yadoa', gift, fake);
    assert.equal(url, 'http://yado-ai:7790/internal/v1/users/user%201/gifts');
    assert.deepEqual(sent, { giftId: 'g1', product: 'yadoa', points: 60, pointsValidDays: 30, membershipDays: 0 });
    assert.equal(claimed.balance, 160);
    assert.equal('isDuplicate' in claimed, false);
  });

  it('出错、连不上、结构不对都是 502，可以重试', async () => {
    const fakes: Array<typeof fetch> = [
      () => Promise.resolve(Response.json({ code: 'X' }, { status: 503 })),
      () => Promise.reject(new TypeError('fetch failed')),
      () => Promise.resolve(Response.json({ points: 'a' })),
    ];
    for (const fake of fakes) {
      await assert.rejects(deliverGift(service, 'u', 'g1', 'yadoa', gift, fake), hasStatus(502));
    }
  });
});

describe('视频和图片', () => {
  const storage = {
    provider: 'aliyun-oss' as const, env: 'dev' as const, bucket: 'b', region: 'cn-guangzhou',
    accessKeyId: 'id', accessKeySecret: 'secret', publicBaseUrl: 'https://avatar.example',
  };
  const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0]);

  it('存进公告自己的文件夹，返回公开地址', async () => {
    let key = '';
    const store = { putObject: (input: { objectKey: string }) => { key = input.objectKey; return Promise.resolve(); } };
    const url = await uploadMedia(storage, store, 'yadoa', 'video/mp4', mp4);
    assert.match(key, /^dev\/announcements\/yadoa\/[0-9a-f-]{36}\.mp4$/);
    assert.equal(url, `https://avatar.example/${key}`);
  });

  it('太大、内容对不上、没存成各有各的错误', async () => {
    const store = { putObject: () => Promise.reject(new Error('down')) };
    await assert.rejects(uploadMedia(storage, store, 'yadoa', 'video/mp4', new Uint8Array(VIDEO_MAX_BYTES + 1)), hasStatus(413));
    await assert.rejects(uploadMedia(storage, store, 'yadoa', 'image/png', mp4), hasStatus(400));
    await assert.rejects(uploadMedia(storage, store, 'yadoa', 'video/mp4', mp4), hasStatus(502));
  });

  it('只认自己文件夹里的地址', () => {
    const base = mediaBaseUrl(storage, 'yadoa');
    const clip = { videoUrl: `${base}a.mp4`, imageUrl: `${base}a.png` };
    assert.equal(isMediaOwned({ 'zh-Hans': { light: clip, dark: null } }, base), true);
    assert.equal(isMediaOwned({ en: { light: clip, dark: { ...clip, imageUrl: 'https://evil.example/a.png' } } }, base), false);
    assert.equal(isMediaOwned({ en: { light: clip, dark: null } }, null), false);
    assert.equal(isMediaOwned(null, null), true);
  });

  it('Content-Type 去掉参数、不分大小写', () => {
    assert.equal(parseMediaContentType('Video/MP4; codecs=avc1'), 'video/mp4');
    assert.equal(parseMediaContentType('image/gif'), null);
    assert.equal(parseMediaContentType(undefined), null);
  });
});

describe('核对名单', () => {
  it('邮箱、ID、用户名都认，同一个人只算一次，找不到的单列', async () => {
    const result = await resolveUsers(
      {
        getUserSummary: (id) => Promise.resolve(id === 'id1' ? user('id1') : null),
        findUser: (field, value) => Promise.resolve(field === 'primaryEmail' && value === 'id1@example.com' ? user('id1') : field === 'username' && value === 'bean' ? user('id2') : null),
      },
      ['id1', 'id1@example.com', 'bean', 'nobody', 'x@example.com', 'id1'],
    );
    assert.deepEqual(result.found.map((item) => item.userId), ['id1', 'id2']);
    assert.deepEqual(result.missing, ['nobody', 'x@example.com']);
  });
});

describe('发布时的校验', () => {
  const base = {
    id: '3f0e8a52-7f0b-4c55-9f5c-0d6f3c1b2a10', product: 'yadoa', type: 'notice', minVersion: null, endsAt: null, recipients: null,
    texts: { 'zh-Hans': { title: '标题', body: '正文' } }, media: null, action: null, gift: null,
  };
  /** 是否通过校验 */
  const isValid = (overrides: Record<string, unknown>): boolean => PublishAnnouncementSchema.safeParse({ ...base, ...overrides }).success;

  it('各类型的必填项', () => {
    assert.equal(isValid({}), true);
    assert.equal(isValid({ texts: { 'zh-Hans': { title: '标题', body: null } } }), false);
    assert.equal(isValid({ texts: { ...base.texts, en: { title: 'Title', body: null } } }), false);
    assert.equal(isValid({ type: 'feature' }), false);
    assert.equal(isValid({ type: 'feature', minVersion: '1.8' }), true);
    assert.equal(isValid({ type: 'gift' }), false);
    assert.equal(isValid({ type: 'gift', gift }), true);
    assert.equal(isValid({ type: 'greeting', gift: { ...gift, points: 0 } }), false);
    assert.equal(isValid({ type: 'feature', minVersion: '1.8', gift }), false);
  });

  it('网页只收 https；带礼物时不能再配跳转；有礼物的产品才能送', () => {
    assert.equal(isValid({ action: { kind: 'web', url: 'http://example.com' } }), false);
    assert.equal(isValid({ action: { kind: 'web', url: 'https://example.com' } }), true);
    assert.equal(isValid({ type: 'gift', gift, action: { kind: 'page', page: 'budget' } }), false);
    assert.equal(isValid({ product: 'yadoi', type: 'gift', gift }), false);
  });
});
