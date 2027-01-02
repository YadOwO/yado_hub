import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { confirmCode, contentCode, describeConflict, describeDraft, describeSent, isSameAnnouncement, mapMedia, parseDraft } from './lib.mjs';

const base = { type: 'greeting', texts: { 'zh-Hans': { title: '新年快乐' } } };
const parse = (overrides = {}) => parseDraft(JSON.stringify({ ...base, ...overrides }));

describe('代发公告的草稿', () => {
  it('补齐没写的字段', () => {
    const draft = parse({ gift: { points: 60 }, endsAt: '2027-01-04T00:00:00+08:00' });
    assert.equal(draft.product, 'yadoa');
    assert.equal(draft.texts['zh-Hans'].body, null);
    assert.equal(draft.endsAt, '2027-01-03T16:00:00.000Z');
    assert.deepEqual(draft.gift, { points: 60, pointsValidDays: 30, membershipDays: 0, allowsNewAccounts: false });
  });

  it('拦住写错的：字段名、类型、语言、没写时区的时间、缺简体', () => {
    for (const wrong of [{ gifts: {} }, { type: 'news' }, { texts: { 'zh-Hans': { title: 'a' }, zh: { title: 'b' } } },
      { endsAt: '2027-01-04T00:00:00' }, { endsAt: '明天' }, { texts: { en: { title: 'a' } } }]) {
      assert.throws(() => parse(wrong), JSON.stringify(wrong));
    }
  });

  it('确认码：内容、视频、发到哪改了都会变，服务器的先后不影响', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'announce-'));
    const path = join(folder, 'draft.json');
    writeFileSync(join(folder, 'a.mp4'), 'one');
    writeFileSync(join(folder, 'a.png'), 'image');
    const id = '7ffa0c47-05dd-4f53-926e-7994f91dcba4';
    const media = { 'zh-Hans': { light: { video: 'a.mp4', image: 'a.png' } } };
    const code = await confirmCode(parse({ id, media }), path, ['cn', 'us']);
    assert.equal(await confirmCode(parse({ id, media }), path, ['us', 'cn']), code);
    assert.notEqual(await confirmCode(parse({ id, media }), path, ['cn']), code);
    assert.notEqual(await confirmCode(parse({ id, media, gift: { points: 1 } }), path, ['cn', 'us']), code);
    writeFileSync(join(folder, 'a.mp4'), 'two');
    assert.notEqual(await confirmCode(parse({ id, media }), path, ['cn', 'us']), code);
  });

  it('试发后只有内容变了才要重新试发，改结束时间、最低版本、记下试发结果都不用', async () => {
    const id = '7ffa0c47-05dd-4f53-926e-7994f91dcba4';
    const code = await contentCode(parse({ id }), 'draft.json');
    assert.equal(await contentCode(parse({ id, endsAt: '2027-01-04T00:00:00Z', minVersion: '1.8', trials: { dev: { id, code } } }), 'draft.json'), code);
    assert.notEqual(await contentCode(parse({ id, gift: { points: 1 } }), 'draft.json'), code);
  });

  it('视频换成传好的地址，没有深色时为 null', async () => {
    const media = await mapMedia({ en: { light: { video: 'a.mp4', image: 'a.png' } } }, async (file) => `https://x/${file}`);
    assert.deepEqual(media, { en: { light: { videoUrl: 'https://x/a.mp4', imageUrl: 'https://x/a.png' }, dark: null } });
  });

  it('给用户看的内容写明礼物、缺英文和发到哪', () => {
    const text = describeDraft(parse({ gift: { points: 60, membershipDays: 7 } }), ['广州（线上）']);
    assert.match(text, /60 点.*7 天会员/);
    assert.match(text, /英文用户看不到/);
    assert.match(text, /广州（线上），所有人/);
  });

  it('礼物写明新账号能不能领', () => {
    const open = describeDraft(parse({ gift: { points: 60, allowsNewAccounts: true } }), []);
    assert.match(open, /新账号也能领/);
    assert.doesNotMatch(open, /只给发布之前注册的账号/);
    assert.match(describeDraft(parse({ gift: { points: 60 } }), []), /只给发布之前注册的账号/);
  });
});

describe('服务器返回的是不是要发的那份', () => {
  const clip = { videoUrl: 'https://x/a.mp4', imageUrl: 'https://x/a.png' };
  const expected = {
    product: 'yadoa',
    type: 'greeting',
    texts: { 'zh-Hans': { title: '新年快乐', body: null }, en: { title: 'Happy New Year', body: null } },
    media: { 'zh-Hans': { light: clip, dark: null } },
    action: null,
    gift: { points: 60, pointsValidDays: 30, membershipDays: 0, allowsNewAccounts: false },
    minVersion: '1.8',
    endsAt: '2027-01-03T16:00:00.000Z',
  };

  it('字段先后不同也算一样', () => {
    const sent = {
      ...expected,
      texts: { en: { body: null, title: 'Happy New Year' }, 'zh-Hans': { body: null, title: '新年快乐' } },
      gift: { allowsNewAccounts: false, membershipDays: 0, pointsValidDays: 30, points: 60 },
    };
    assert.equal(isSameAnnouncement(sent, expected), true);
  });

  it('ID、统计、是不是试发这些不比', () => {
    const sent = { ...expected, id: 'a', seq: 2, isTrial: false, audience: 'all', createdAt: '2027-01-01T00:00:00.000Z', stoppedAt: null, stats: { shown: 5 } };
    const trial = { ...expected, id: 'b', seq: 1, isTrial: true, audience: 'users', createdAt: '2026-12-31T00:00:00.000Z', stoppedAt: '2027-01-01T00:00:00.000Z', stats: { shown: 1 } };
    assert.equal(isSameAnnouncement(sent, trial), true);
  });

  it('产品、类型、文字、视频、按钮、礼物、最低版本、结束时间，改了哪样都能发现', () => {
    const changes = {
      product: 'yadoi',
      type: 'notice',
      texts: { ...expected.texts, 'zh-Hans': { title: '新年快乐', body: '谢谢' } },
      media: { 'zh-Hans': { light: { ...clip, videoUrl: 'https://x/b.mp4' }, dark: null } },
      action: { kind: 'page', page: 'budget' },
      gift: { ...expected.gift, points: 61 },
      minVersion: null,
      endsAt: '2027-01-04T16:00:00.000Z',
    };
    for (const [key, value] of Object.entries(changes)) {
      assert.equal(isSameAnnouncement({ ...expected, [key]: value }, expected), false, key);
    }
  });
});

describe('用户改过的草稿', () => {
  /** 只勾了广州、只传了广州的浅色视频，标题还空着 */
  const current = {
    id: 'a', product: 'yadoa', type: 'feature', targets: ['cn'], texts: { 'zh-Hans': { title: '', body: '用户改的' } },
    media: { cn: { 'zh-Hans': { light: { videoUrl: 'https://x/a.mp4', imageUrl: 'https://x/a.png' }, dark: null } } },
    action: null, gift: null, minVersion: '1.8', endsAt: null, trialIds: {}, updatedAt: '2026-12-29T09:42:26.412Z',
  };

  it('打印现在的内容和再存一次要带的时间；标题还空着、只传了一台的视频也不出错', () => {
    const text = describeConflict(current);
    assert.match(text, /用户改的/);
    assert.match(text, /视频：简体/);
    assert.match(text, /https:\/\/x\/a\.mp4/);
    assert.match(text, /https:\/\/x\/a\.png/);
    assert.match(text, /下载到草稿文件旁边/);
    assert.match(text, /管理端现在勾的服务器：cn/);
    assert.match(text, /--seen 2026-12-29T09:42:26\.412Z/);
  });

  it('没有视频时不提下载，没勾服务器时写明', () => {
    const text = describeConflict({ ...current, media: null, targets: [] });
    assert.doesNotMatch(text, /下载到草稿文件旁边/);
    assert.match(text, /管理端现在没勾服务器/);
  });
});

describe('已发公告的总数', () => {
  /** 一条已发的公告，统计由用例给 */
  const sent = (stats) => describeSent({
    id: 'a', type: 'notice', texts: { 'zh-Hans': { title: '通知' } }, gift: null, audience: 'all', isTrial: false,
    createdAt: '2027-01-01T00:00:00.000Z', endsAt: null, stoppedAt: null, stats: { shown: 9, primary: 2, guestShown: 0, ...stats },
  });

  it('点「知道了」和划掉分开写；老版本报的单独写明分不清，没有就不写', () => {
    assert.match(sent({ acknowledge: 3, swipe: 1, dismiss: 2 }), /3 人点「知道了」、1 人划掉、2 人用老版本关掉（分不清哪种）/);
    assert.doesNotMatch(sent({ acknowledge: 3, swipe: 1, dismiss: 0 }), /老版本/);
  });

  it('只有老版本的数时不写「0 人点知道了」；旧版 hub 没有新的两个数也能写', () => {
    assert.match(sent({ dismiss: 4 }), /2 人点按钮、4 人用老版本关掉（分不清哪种）/);
    assert.match(sent({ dismiss: 0 }), /0 人点「知道了」、0 人划掉；/);
  });
});
