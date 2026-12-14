import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveAvatarStorage } from './avatar-storage.js';

/** 两个 AccessKey 都配了的输入 */
const KEYS = { AVATAR_ACCESS_KEY_ID: 'LTAItestid', AVATAR_ACCESS_KEY_SECRET: 'test-secret' };

describe('resolveAvatarStorage', () => {
  it('两个 AccessKey 加 AVATAR_ENV 都配了才启用，其余取默认值', () => {
    assert.deepEqual(resolveAvatarStorage({ ...KEYS, AVATAR_ENV: 'dev' }), {
      ok: true,
      storage: {
        provider: 'aliyun-oss',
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
      AVATAR_BUCKET: 'other-bucket',
      AVATAR_REGION: 'cn-hangzhou',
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
    const result = resolveAvatarStorage({ AVATAR_ACCESS_KEY_SECRET: 'test-secret', AVATAR_ENV: 'dev' });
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
      { AVATAR_BUCKET: 'Yado_Avatars' },
      { AVATAR_REGION: 'oss-cn-guangzhou' },
      { AVATAR_REGION: 'guangzhou' },
      { AVATAR_PUBLIC_BASE_URL: 'avatar.yado1225.top' },
      { AVATAR_PUBLIC_BASE_URL: 'https://avatar.yado1225.top/?x=1' },
    ]) {
      assert.equal(resolveAvatarStorage(input).ok, false, JSON.stringify(input));
    }
  });

  it('腾讯云：桶名带 APPID、地域必填，公开地址默认是桶的默认域名', () => {
    const result = resolveAvatarStorage({
      ...KEYS,
      AVATAR_STORAGE: 'tencent-cos',
      AVATAR_ENV: 'prod',
      AVATAR_BUCKET: 'yado-avatars-1250000000',
      AVATAR_REGION: 'na-siliconvalley',
    });
    assert.ok(result.ok && result.storage !== null);
    assert.equal(result.storage.provider, 'tencent-cos');
    assert.equal(result.storage.publicBaseUrl, 'https://yado-avatars-1250000000.cos.na-siliconvalley.myqcloud.com');
  });

  it('腾讯云：缺桶名或地域、桶名不带 APPID、域名超过 60 个字符、服务商写错时启动失败', () => {
    for (const input of [
      { AVATAR_STORAGE: 'tencent-cos', AVATAR_REGION: 'na-siliconvalley' },
      { AVATAR_STORAGE: 'tencent-cos', AVATAR_BUCKET: 'yado-avatars-1250000000' },
      { AVATAR_STORAGE: 'tencent-cos', AVATAR_BUCKET: 'yado-avatars', AVATAR_REGION: 'na-siliconvalley' },
      { AVATAR_STORAGE: 'tencent-cos', AVATAR_BUCKET: `${'a'.repeat(30)}-1250000000`, AVATAR_REGION: 'na-siliconvalley' },
      { AVATAR_STORAGE: 'aws-s3' },
    ]) {
      assert.equal(resolveAvatarStorage(input).ok, false, JSON.stringify(input));
    }
  });
});
