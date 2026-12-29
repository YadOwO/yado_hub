import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { confirmCode, contentCode, describeDraft, mapMedia, parseDraft } from './lib.mjs';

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
});
