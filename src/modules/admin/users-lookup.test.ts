/**
 * 管理端批量查询 Logto 用户资料的单元测试：去重、并发上限、跳过已注销用户、请求契约边界。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ILogtoUserSummary } from '../../shared/logto-management.js';
import { AdminUsersLookupRequestSchema, lookupLogtoUsers } from './users-lookup.js';

describe('AdminUsersLookupRequestSchema', () => {
  it('接受 1～100 个非空用户 ID，拒绝空列表、空字符串与超过 100 个', () => {
    const ok = AdminUsersLookupRequestSchema.safeParse({ userIds: [' u1 ', 'u2'] });
    assert.equal(ok.success, true);
    if (ok.success) {
      assert.deepEqual(ok.data.userIds, ['u1', 'u2']);
    }

    assert.equal(AdminUsersLookupRequestSchema.safeParse({ userIds: [] }).success, false);
    assert.equal(AdminUsersLookupRequestSchema.safeParse({ userIds: ['  '] }).success, false);
    assert.equal(
      AdminUsersLookupRequestSchema.safeParse({ userIds: Array.from({ length: 101 }, (_, i) => `u${i}`) }).success,
      false,
    );
  });
});

describe('lookupLogtoUsers', () => {
  it('自动去重、跳过不存在的 404 用户，并限制最大并发数', async () => {
    const called: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const fakeClient = {
      async getUserSummary(userId: string): Promise<ILogtoUserSummary | null> {
        called.push(userId);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        if (userId === 'deleted-user') {
          return null;
        }
        return {
          id: userId,
          username: `name_${userId}`,
          name: `用户 ${userId}`,
          primaryEmail: `${userId}@example.com`,
          lastSignInAt: '2026-12-20T01:00:00.000Z',
          createdAt: '2026-11-01T00:00:00.000Z',
        };
      },
    };

    const result = await lookupLogtoUsers(
      fakeClient,
      ['u1', 'u2', 'u1', 'deleted-user', 'u3', 'u4', 'u5', 'u2'],
      2,
    );

    assert.equal(called.length, 6);
    assert.ok(maxInFlight <= 2, `最大并发不应超过 2，实际为 ${maxInFlight}`);
    assert.deepEqual(Object.keys(result).sort(), ['u1', 'u2', 'u3', 'u4', 'u5']);
    assert.equal(result.u1?.primaryEmail, 'u1@example.com');
    assert.equal('deleted-user' in result, false);
  });

  it('任一查询失败后不再继续查询剩余用户，并抛出原错误', async () => {
    const called: string[] = [];
    const failure = new Error('upstream failed');
    const fakeClient = {
      async getUserSummary(userId: string): Promise<ILogtoUserSummary | null> {
        called.push(userId);
        throw failure;
      },
    };

    await assert.rejects(lookupLogtoUsers(fakeClient, ['u1', 'u2', 'u3'], 1), (error: unknown) => error === failure);
    assert.deepEqual(called, ['u1']);
  });
});
