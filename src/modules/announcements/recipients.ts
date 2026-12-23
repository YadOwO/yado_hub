/** 批量发送前核对名单：把管理员贴进来的邮箱、用户名、用户 ID 换成 Logto 用户。不依赖数据库与环境变量，可单独测试。 */
import type { ILogtoManagementClient, ILogtoUserSummary } from '../../shared/logto-management.js';

/** 一次最多核对多少个，管理端分批调 */
export const MAX_RESOLVE_ENTRIES = 100;

/** 同时向 Logto 查几个 */
const CONCURRENCY = 6;

/** 核对结果 */
export interface IResolvedUsers {
  /** 找到的用户，已去重；label 是昵称、用户名或邮箱，给管理员确认用 */
  found: Array<{ userId: string; label: string }>;
  /** 找不到的原文 */
  missing: string[];
}

/** 找一个用户：带 @ 的按邮箱；其余先当用户 ID，查不到再当用户名 */
async function findOne(
  logto: Pick<ILogtoManagementClient, 'getUserSummary' | 'findUser'>,
  entry: string,
): Promise<ILogtoUserSummary | null> {
  if (entry.includes('@')) {
    return logto.findUser('primaryEmail', entry);
  }
  return (await logto.getUserSummary(entry)) ?? logto.findUser('username', entry);
}

/** 逐个核对名单；同一个人写了几遍只算一次。Logto 出错时整批失败，由管理员重试 */
export async function resolveUsers(
  logto: Pick<ILogtoManagementClient, 'getUserSummary' | 'findUser'>,
  entries: readonly string[],
): Promise<IResolvedUsers> {
  const unique = [...new Set(entries)];
  const found = new Map<string, string>();
  const missing: string[] = [];
  for (let start = 0; start < unique.length; start += CONCURRENCY) {
    const batch = unique.slice(start, start + CONCURRENCY);
    const users = await Promise.all(batch.map((entry) => findOne(logto, entry)));
    users.forEach((user, index) => {
      if (user === null) {
        missing.push(batch[index] ?? '');
      } else {
        found.set(user.id, user.name ?? user.username ?? user.primaryEmail ?? user.id);
      }
    });
  }
  return { found: [...found].map(([userId, label]) => ({ userId, label })), missing };
}
