/**
 * 机器鉴权：不走 Logto 登录、用机器凭证的接口。两种凭证互不通用，各自只能访问自己的接口：
 * - agentd（跑在 Mac 上的 agent 编排服务）同步状态：/v1/agents，AGENT_MACHINE_TOKENS；
 * - agent 代发公告：/v1/announcement-publisher，ANNOUNCEMENT_PUBLISHER_TOKENS。
 *
 * 服务端只存凭证的 sha256，比对时用定长比较，避免按耗时猜出哈希。
 */
import { createHash, timingSafeEqual } from 'node:crypto';

import { createMiddleware } from 'hono/factory';

import { env } from '../config/env.js';
import { parseBearerToken } from '../shared/bearer.js';
import { unauthorized } from '../shared/errors.js';
import type { AppEnv } from '../types.js';

/** 按凭证找名字；找不到时返回 null */
function findMachine(tokens: ReadonlyMap<string, string>, token: string): string | null {
  const digest = createHash('sha256').update(token).digest();
  for (const [hash, machineId] of tokens) {
    if (timingSafeEqual(digest, Buffer.from(hash, 'hex'))) {
      return machineId;
    }
  }
  return null;
}

/** 创建一个机器鉴权中间件：要求请求带名单里的凭证，并把名字写入 context 的 machineId */
function createMachineAuth(tokens: ReadonlyMap<string, string>): ReturnType<typeof createMiddleware<AppEnv>> {
  return createMiddleware<AppEnv>(async (c, next) => {
    const token = parseBearerToken(c.req.header('Authorization'));
    if (token === null) {
      throw unauthorized('缺少机器凭证');
    }
    const machineId = findMachine(tokens, token);
    if (machineId === null) {
      throw unauthorized('机器凭证不对');
    }
    c.set('machineId', machineId);
    await next();
  });
}

/** 要求请求带 agentd 的机器凭证 */
export const requireMachine = createMachineAuth(env.agentMachineTokens);

/** 要求请求带代发公告的凭证 */
export const requireAnnouncementPublisher = createMachineAuth(env.announcementPublisherTokens);
