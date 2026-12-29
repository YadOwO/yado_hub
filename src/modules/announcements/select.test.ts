import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareVersions, selectAnnouncements, type ICandidate } from './select.js';

/** 拼一条公告，默认是简体、所有版本的通知 */
function candidate(id: string, overrides: Partial<ICandidate> = {}): ICandidate {
  return {
    id,
    type: 'notice',
    minVersion: null,
    isTrial: false,
    createdAt: new Date('2027-01-01T00:00:00Z'),
    texts: { 'zh-Hans': { title: `${id} 标题`, body: '正文' }, en: { title: `${id} title`, body: 'Body' } },
    media: null,
    action: null,
    gift: null,
    ...overrides,
  };
}

/** 只看挑出来的 ID */
const ids = (items: ReturnType<typeof selectAnnouncements>): string[] => items.map((item) => item.id);

describe('挑公告', () => {
  it('版本号按数字比，缺的段算 0', () => {
    assert.ok(compareVersions('1.10', '1.9') > 0);
    assert.equal(compareVersions('1.8', '1.8.0'), 0);
    assert.ok(compareVersions('1.8', '1.8.1') < 0);
  });

  it('没到最低版本的不给', () => {
    const items = [candidate('a', { minVersion: '1.10' }), candidate('b', { minVersion: '1.9' })];
    assert.deepEqual(ids(selectAnnouncements(items, '1.9.2', 'zh-Hans')), ['b']);
  });

  it('通知、礼物、祝福、新功能的先后；同类新的在前；新功能只留最新一条', () => {
    const later = new Date('2027-02-01T00:00:00Z');
    const items = [
      candidate('feature-old', { type: 'feature' }),
      candidate('feature-new', { type: 'feature', createdAt: later }),
      candidate('greeting', { type: 'greeting' }),
      candidate('gift', { type: 'gift' }),
      candidate('notice-old'),
      candidate('notice-new', { createdAt: later }),
    ];
    assert.deepEqual(ids(selectAnnouncements(items, '1.8', 'zh-Hans')), ['notice-new', 'notice-old', 'gift', 'greeting', 'feature-new']);
  });

  it('试发的排最前、不看最低版本；新功能的最低版本给成很大，新装过的手机也会弹；不挤掉正式的新功能', () => {
    const items = [
      candidate('notice'),
      candidate('feature', { type: 'feature', minVersion: '1.8' }),
      candidate('trial', { type: 'feature', minVersion: '1.10', isTrial: true }),
    ];
    const result = selectAnnouncements(items, '1.9', 'zh-Hans');
    assert.deepEqual(ids(result), ['trial', 'notice', 'feature']);
    assert.ok(compareVersions(result[0]?.minVersion ?? '0', '1.9') > 0);
    assert.equal(result[2]?.minVersion, '1.8');
  });

  it('新功能以外的不限条数，排在后面的也要给', () => {
    const notices = Array.from({ length: 6 }, (_, index) => candidate(`notice-${index}`));
    const result = ids(selectAnnouncements([candidate('gift', { type: 'gift' }), ...notices], '1.8', 'zh-Hans'));
    assert.deepEqual(result.toSorted(), ['gift', ...notices.map((item) => item.id)].toSorted());
    assert.equal(result.at(-1), 'gift');
  });

  it('没填繁体用简体，没填英文不给英文用户；视频同理，但只少视频不少文字', () => {
    const clip = { videoUrl: 'https://a.example/v.mp4', imageUrl: 'https://a.example/v.png' };
    const chineseOnly = candidate('a', { texts: { 'zh-Hans': { title: '标题', body: '' } } });
    assert.equal(selectAnnouncements([chineseOnly], '1.8', 'zh-Hant')[0]?.title, '标题');
    assert.equal(selectAnnouncements([chineseOnly], '1.8', 'zh-Hant')[0]?.body, null);
    assert.deepEqual(selectAnnouncements([chineseOnly], '1.8', 'en'), []);
    const withMedia = candidate('b', { media: { 'zh-Hans': { light: clip, dark: null } } });
    assert.deepEqual(selectAnnouncements([withMedia], '1.8', 'zh-Hant')[0]?.media, { light: clip, dark: null });
    assert.equal(selectAnnouncements([withMedia], '1.8', 'en')[0]?.media, null);
    assert.equal(selectAnnouncements([withMedia], '1.8', 'en')[0]?.title, 'b title');
  });

  it('给 App 的礼物不带内部的领取条件', () => {
    const gift = { points: 60, pointsValidDays: 30, membershipDays: 7, allowsNewAccounts: false };
    const item = selectAnnouncements([candidate('a', { type: 'gift', gift })], '1.8', 'en')[0];
    assert.deepEqual(item?.gift, { points: 60, pointsValidDays: 30, membershipDays: 7 });
  });
});
