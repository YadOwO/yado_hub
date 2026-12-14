/**
 * 昵称：（配了内容审核时）先审再写进 Logto。清空昵称不用审。
 *
 * 本文件不 import config/env.ts 与数据库，Logto、审核与记录由调用方传入，方便单独测试。
 * 日志只记用户 ID、产品与审核结论，不记昵称原文。
 */
import { randomUUID } from 'node:crypto';

import type { ProductCode } from '../../config/products.js';
import type { IModerationVerdict } from '../../shared/aliyun-green.js';
import { ContentModerationError } from '../../shared/aliyun-green.js';
import { contentModerationUnavailable, contentRejected, errorName } from '../../shared/errors.js';
import type { ILogtoManagementClient } from '../../shared/logto-management.js';
import type { NameChangedDTO } from './schemas.js';

/** 昵称最长多少个字符，和 Logto 用户表 name 字段、App 的 AccountProfile.nameMaxLength 一致 */
export const NAME_MAX_LENGTH = 128;

/** 改昵称用到的外部能力，由调用方接上 Logto、审核服务与数据库 */
export interface INameChangeDeps {
  /** 写 Logto 资料 */
  logto: Pick<ILogtoManagementClient, 'updateUserProfile'>;
  /** 审一个昵称；null 表示这台服务器不审 */
  moderate: ((content: string, dataId: string) => Promise<IModerationVerdict>) | null;
  /** 记下一次审核结论（合规记录） */
  recordModeration: (verdict: IModerationVerdict) => Promise<void>;
  /** 生成审核的 dataId，默认随机 UUID */
  uuid?: () => string;
}

/** 去掉首尾空白；空串按清空处理 */
export function normalizeName(name: string | null): string | null {
  const trimmed = name?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/**
 * 改昵称：去掉首尾空白，空串等同清空；非空时先审（配了审核时），通过后写进 Logto。
 * 长度与字符的校验由路由的 Zod 契约做，这里不再重复。
 *
 * @throws 422 CONTENT_REJECTED（details.field 为 name）：审核没通过
 * @throws 403 ACCOUNT_DELETED：用户已在注销名单里（审核期间注销先完成），没写 Logto
 * @throws 502 CONTENT_MODERATION_UNAVAILABLE：调审核服务失败
 * @throws 502 PROFILE_UPDATE_FAILED：写 Logto 失败
 */
export async function changeName(
  deps: INameChangeDeps,
  product: ProductCode,
  userId: string,
  name: string | null,
): Promise<NameChangedDTO> {
  const normalized = normalizeName(name);
  if (normalized !== null && deps.moderate !== null) {
    let verdict: IModerationVerdict;
    try {
      verdict = await deps.moderate(normalized, (deps.uuid?.() ?? randomUUID()).toLowerCase());
    } catch (error) {
      const detail =
        error instanceof ContentModerationError
          ? { operation: error.action, detail: error.detail }
          : { error: errorName(error) };
      console.error(JSON.stringify({ event: 'name_change_failed', step: 'moderation', userId, product, ...detail }));
      throw contentModerationUnavailable();
    }
    await deps.recordModeration(verdict);
    console.log(
      JSON.stringify({
        event: 'name_moderated',
        userId,
        product,
        isAllowed: verdict.isAllowed,
        riskLevel: verdict.riskLevel,
        labels: verdict.labels,
        requestId: verdict.requestId,
      }),
    );
    if (!verdict.isAllowed) {
      throw contentRejected('name');
    }
  }
  await deps.logto.updateUserProfile(userId, { name: normalized });
  return { name: normalized };
}
