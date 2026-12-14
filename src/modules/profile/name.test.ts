import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { ContentModerationError, type IModerationVerdict } from '../../shared/aliyun-green.js';
import { AppError, ErrorCode } from '../../shared/errors.js';
import type { ILogtoProfilePatch } from '../../shared/logto-management.js';
import { changeName, normalizeName, type INameChangeDeps } from './name.js';

/** 按需组装改昵称的依赖，记录写 Logto、审核与记录的调用 */
function buildDeps(
  moderate: INameChangeDeps['moderate'],
): INameChangeDeps & { logtoCalls: ILogtoProfilePatch[]; recorded: IModerationVerdict[]; moderated: string[] } {
  const logtoCalls: ILogtoProfilePatch[] = [];
  const recorded: IModerationVerdict[] = [];
  const moderated: string[] = [];
  return {
    logto: {
      updateUserProfile: (_userId, patch) => {
        logtoCalls.push(patch);
        return Promise.resolve();
      },
    },
    moderate:
      moderate === null
        ? null
        : (content, dataId) => {
            moderated.push(content);
            return moderate(content, dataId);
          },
    recordModeration: (verdict) => {
      recorded.push(verdict);
      return Promise.resolve();
    },
    logtoCalls,
    recorded,
    moderated,
  };
}

describe('changeName', () => {
  beforeEach(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });
  afterEach(() => {
    mock.restoreAll();
  });

  it('去掉首尾空白；空串、只有空白、null 都按清空处理', () => {
    assert.equal(normalizeName('  小芽 '), '小芽');
    assert.equal(normalizeName('   '), null);
    assert.equal(normalizeName(''), null);
    assert.equal(normalizeName(null), null);
  });

  it('审核通过：记下结论后写 Logto', async () => {
    const verdict: IModerationVerdict = { isAllowed: true, riskLevel: 'none', labels: [], requestId: 'r1' };
    const deps = buildDeps(() => Promise.resolve(verdict));
    assert.deepEqual(await changeName(deps, 'yadoa', 'u1', ' 小芽 '), { name: '小芽' });
    assert.deepEqual(deps.moderated, ['小芽']);
    assert.deepEqual(deps.recorded, [verdict]);
    assert.deepEqual(deps.logtoCalls, [{ name: '小芽' }]);
  });

  it('审核没通过：记下结论，不写 Logto，抛 422 CONTENT_REJECTED name；日志不带昵称', async () => {
    const log = mock.method(console, 'log', () => undefined);
    const deps = buildDeps(() =>
      Promise.resolve({ isAllowed: false, riskLevel: 'high', labels: ['political_content'], requestId: 'r2' }),
    );
    await assert.rejects(
      changeName(deps, 'yadoa', 'u1', '不该进日志的名字'),
      (error) =>
        error instanceof AppError &&
        error.status === 422 &&
        error.code === ErrorCode.ContentRejected &&
        JSON.stringify(error.details) === JSON.stringify({ field: 'name' }),
    );
    assert.equal(deps.recorded.length, 1);
    assert.deepEqual(deps.logtoCalls, []);
    assert.ok(!JSON.stringify(log.mock.calls.map((call) => call.arguments)).includes('不该进日志的名字'));
  });

  it('审核服务出错：不写 Logto，抛 502 CONTENT_MODERATION_UNAVAILABLE', async () => {
    const deps = buildDeps(() => Promise.reject(new ContentModerationError('TextModerationPlus', 'TimeoutError')));
    await assert.rejects(
      changeName(deps, 'yadoa', 'u1', '小芽'),
      (error) => error instanceof AppError && error.status === 502 && error.code === ErrorCode.ContentModerationUnavailable,
    );
    assert.deepEqual(deps.logtoCalls, []);
  });

  it('清空昵称不用审；没配审核时直接写', async () => {
    const moderated = buildDeps(() => Promise.reject(new Error('不该被调用')));
    assert.deepEqual(await changeName(moderated, 'yadoa', 'u1', '  '), { name: null });
    assert.deepEqual(moderated.logtoCalls, [{ name: null }]);

    const unmoderated = buildDeps(null);
    assert.deepEqual(await changeName(unmoderated, 'yadoa', 'u1', '小芽'), { name: '小芽' });
    assert.deepEqual(unmoderated.recorded, []);
  });
});
