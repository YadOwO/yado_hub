/**
 * 换头像、改昵称共用的内容审核流程：调审核 → 记合规记录 → 记审核结论日志 → 不通过时拒绝。
 *
 * 两处的合规记录与日志字段必须一致，所以放在这里统一维护，日志事件名按 kind 拼出（如 avatar_moderated、name_moderated）。
 * 本文件不 import config/env.ts 与数据库，审核与记录由调用方传入，方便单独测试。
 * 日志只记用户 ID、产品、步骤、错误名与审核结论，不记图片地址、昵称原文。
 */
import type { ProductCode } from '../../config/products.js';
import { ContentModerationError, type IModerationVerdict } from '../../shared/aliyun-green.js';
import {
  contentModerationUnavailable,
  contentRejected,
  errorName,
  type ContentRejectedField,
} from '../../shared/errors.js';

/** 从调审核失败的异常中取出可安全写入日志的说明：审核请求失败带操作与说明，其他只带错误名 */
function describeModerationFailure(error: unknown): Record<string, string> {
  if (error instanceof ContentModerationError) {
    return { operation: error.action, detail: error.detail };
  }
  return { error: errorName(error) };
}

/**
 * 审一次头像或昵称：调审核服务，记下合规记录和审核结论日志，不通过时拒绝。
 *
 * 记合规记录失败时异常原样抛出，不再记结论日志、也不拒绝。
 *
 * @param kind 审的是头像还是昵称，决定日志事件名与 422 的 details.field
 * @param context 日志里带的用户 ID 与产品
 * @param run 调审核服务，返回审核结论
 * @param recordModeration 记下审核结论（合规记录）
 * @throws 502 CONTENT_MODERATION_UNAVAILABLE：调审核服务失败
 * @throws 422 CONTENT_REJECTED（details.field 为 kind）：审核没通过
 */
export async function moderateProfileContent(
  kind: ContentRejectedField,
  context: { userId: string; product: ProductCode },
  run: () => Promise<IModerationVerdict>,
  recordModeration: (verdict: IModerationVerdict) => Promise<void>,
): Promise<void> {
  let verdict: IModerationVerdict;
  try {
    verdict = await run();
  } catch (error) {
    console.error(
      JSON.stringify({
        event: `${kind}_change_failed`,
        step: 'moderation',
        userId: context.userId,
        product: context.product,
        ...describeModerationFailure(error),
      }),
    );
    throw contentModerationUnavailable();
  }
  await recordModeration(verdict);
  console.log(
    JSON.stringify({
      event: `${kind}_moderated`,
      userId: context.userId,
      product: context.product,
      isAllowed: verdict.isAllowed,
      riskLevel: verdict.riskLevel,
      labels: verdict.labels,
      requestId: verdict.requestId,
    }),
  );
  if (!verdict.isAllowed) {
    throw contentRejected(kind);
  }
}
