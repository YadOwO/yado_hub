/**
 * 管理端批量查询 Logto 用户资料的契约与纯并发批量查询逻辑（不读环境变量、不连数据库）。
 *
 * 仅由 /v1/admin/users/lookup 调用，供 yado_console 把 Logto userId 映射成可读的用户名、昵称、主邮箱与最近登录时间。
 * 日志绝不输出邮箱、用户名、昵称等用户隐私字段。
 */
import { z } from '@hono/zod-openapi';

import type { ILogtoManagementClient } from '../../shared/logto-management.js';

/** 单次批量查询最多允许的 userId 数量 */
export const MAX_ADMIN_USER_LOOKUP_IDS = 100;

/** 向 Logto 并发查询单个用户资料的并发上限，避免一次请求打爆上游 */
export const ADMIN_USER_LOOKUP_CONCURRENCY = 6;

/** 批量查用户资料的请求体 */
export const AdminUsersLookupRequestSchema = z
  .object({
    userIds: z
      .array(z.string().trim().min(1).max(128))
      .min(1)
      .max(MAX_ADMIN_USER_LOOKUP_IDS)
      .openapi({
        description: '要查询的 Logto 用户 ID（sub）列表，最多 100 个，服务端自动去重',
        example: ['user_abc123'],
      }),
  })
  .openapi('AdminUsersLookupRequest');

/** 单个用户的管理端资料摘要 */
export const AdminUserProfileSchema = z
  .object({
    id: z.string().openapi({ description: 'Logto 用户 ID（sub）' }),
    username: z.string().nullable().openapi({ description: '用户名；未设置时为 null' }),
    name: z.string().nullable().openapi({ description: '昵称；未设置时为 null' }),
    primaryEmail: z.string().nullable().openapi({ description: '主邮箱；未设置时为 null' }),
    lastSignInAt: z.string().datetime().nullable().openapi({ description: '最近登录时刻（ISO 8601）；未登录过时为 null' }),
    createdAt: z.string().datetime().nullable().openapi({ description: '账号创建时刻（ISO 8601）；未记录时为 null' }),
  })
  .openapi('AdminUserProfile');

/** 批量查用户资料的响应体 */
export const AdminUsersLookupResponseSchema = z
  .object({
    users: z.record(z.string(), AdminUserProfileSchema).openapi({
      description: '按 userId 索引的 Logto 用户资料；已注销或不存在的用户不在映射中',
    }),
  })
  .openapi('AdminUsersLookupResponse');

/** 单个用户的管理端资料类型 */
export type AdminUserProfile = z.infer<typeof AdminUserProfileSchema>;

/** 批量查用户资料的响应类型 */
export type AdminUsersLookupResponse = z.infer<typeof AdminUsersLookupResponseSchema>;

/**
 * 去重并受限并发地批量查询 Logto 用户资料。
 *
 * 404（已注销或不存在）的用户静默省略；若上游返回 502 等错误则抛出，由路由交给全局错误处理。
 */
export async function lookupLogtoUsers(
  client: Pick<ILogtoManagementClient, 'getUserSummary'>,
  userIds: readonly string[],
  concurrency: number = ADMIN_USER_LOOKUP_CONCURRENCY,
): Promise<Record<string, AdminUserProfile>> {
  const uniqueIds = [...new Set(userIds)];
  const result: Record<string, AdminUserProfile> = {};
  if (uniqueIds.length === 0) {
    return result;
  }

  let cursor = 0;
  /** 任一查询失败后其余 worker 不再领取新的 userId，避免整批已失败后继续打 Logto */
  let hasFailed = false;
  const workerCount = Math.min(Math.max(1, concurrency), uniqueIds.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!hasFailed && cursor < uniqueIds.length) {
      const index = cursor;
      cursor += 1;
      const userId = uniqueIds[index];
      if (userId === undefined) {
        continue;
      }
      let summary: Awaited<ReturnType<typeof client.getUserSummary>>;
      try {
        summary = await client.getUserSummary(userId);
      } catch (error) {
        hasFailed = true;
        throw error;
      }
      if (summary !== null) {
        // 按契约逐字段构造，契约字段增删时这里会编译报错，也不会把多余字段带进响应
        result[userId] = {
          id: summary.id,
          username: summary.username,
          name: summary.name,
          primaryEmail: summary.primaryEmail,
          lastSignInAt: summary.lastSignInAt,
          createdAt: summary.createdAt,
        };
      }
    }
  });

  await Promise.all(workers);
  return result;
}
