import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveAvatarStorage } from './avatar-storage.js';

/** 两个 AccessKey 都配了的输入 */
const KEYS = { AVATAR_OSS_ACCESS_KEY_ID: 'LTAItestid', AVATAR_OSS_ACCESS_KEY_SECRET: 'test-secret' };

describe('resolveAvatarStorage', () => {
  it('两个 AccessKey 加 AVATAR_ENV 都配了才启用，其余取默认值', () => {
    assert.deepEqual(resolveAvatarStorage({ ...KEYS, AVATAR_ENV: 'dev' }), {
      ok: true,
      storage: {
        env: 'dev',
        bucket: 'yado-avatars',
        region: 'cn-guangzhou',
        accessKeyId: 'LTAItestid',
        accessKeySecret: 'test-secret',
        publicBaseUrl: 'https://avatar.yado1225.top',
      },
      warning: null,
    });
  });

  it('自定义桶、地域与公开地址，公开地址去掉末尾的 /', () => {
    const result = resolveAvatarStorage({
      ...KEYS,
      AVATAR_ENV: 'prod',
      AVATAR_OSS_BUCKET: 'other-bucket',
      AVATAR_OSS_REGION: 'cn-hangzhou',
      AVATAR_PUBLIC_BASE_URL: 'https://cdn.example.com/',
    });
    assert.ok(result.ok && result.storage !== null);
    assert.equal(result.storage.env, 'prod');
    assert.equal(result.storage.bucket, 'other-bucket');
    assert.equal(result.storage.region, 'cn-hangzhou');
    assert.equal(result.storage.publicBaseUrl, 'https://cdn.example.com');
  });

  it('都没配：未启用并提示', () => {
    const result = resolveAvatarStorage({});
    assert.ok(result.ok);
    assert.equal(result.storage, null);
    assert.match(result.warning ?? '', /未配置/);
  });

  it('只配一个 AccessKey：按未配置处理并提示，提示里不带密钥', () => {
    const result = resolveAvatarStorage({ AVATAR_OSS_ACCESS_KEY_SECRET: 'test-secret', AVATAR_ENV: 'dev' });
    assert.ok(result.ok);
    assert.equal(result.storage, null);
    assert.match(result.warning ?? '', /只配了一个/);
    assert.ok(!(result.warning ?? '').includes('test-secret'));
  });

  it('启用时 AVATAR_ENV 必填', () => {
    assert.equal(resolveAvatarStorage(KEYS).ok, false);
  });

  it('AVATAR_ENV、桶名、地域、公开地址写了就要合法', () => {
    for (const input of [
      { AVATAR_ENV: 'staging' },
      { AVATAR_OSS_BUCKET: 'Yado_Avatars' },
      { AVATAR_OSS_REGION: 'oss-cn-guangzhou' },
      { AVATAR_OSS_REGION: 'guangzhou' },
      { AVATAR_PUBLIC_BASE_URL: 'avatar.yado1225.top' },
      { AVATAR_PUBLIC_BASE_URL: 'https://avatar.yado1225.top/?x=1' },
    ]) {
      assert.equal(resolveAvatarStorage(input).ok, false, JSON.stringify(input));
    }
  });
});
