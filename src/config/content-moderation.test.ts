import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveContentModeration } from './content-moderation.js';

describe('resolveContentModeration', () => {
  it('两个 AccessKey 都配了才启用，地域默认 cn-shanghai', () => {
    assert.deepEqual(
      resolveContentModeration({ CONTENT_MODERATION_ACCESS_KEY_ID: 'id', CONTENT_MODERATION_ACCESS_KEY_SECRET: 'secret' }),
      { ok: true, config: { region: 'cn-shanghai', accessKeyId: 'id', accessKeySecret: 'secret' }, warning: null },
    );
  });

  it('都没配或只配一个：不启用，给出提示且提示里没有密钥', () => {
    const none = resolveContentModeration({});
    assert.ok(none.ok && none.config === null && none.warning !== null);
    const half = resolveContentModeration({ CONTENT_MODERATION_ACCESS_KEY_SECRET: 'secret' });
    assert.ok(half.ok && half.config === null && half.warning !== null && !half.warning.includes('secret'));
  });

  it('地域格式不对时启动失败', () => {
    assert.equal(resolveContentModeration({ CONTENT_MODERATION_REGION: 'green-cip.cn-shanghai.aliyuncs.com' }).ok, false);
    assert.equal(resolveContentModeration({ CONTENT_MODERATION_REGION: 'cn-shenzhen' }).ok, true);
  });
});
