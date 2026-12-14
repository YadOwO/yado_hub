/**
 * 内容审核（阿里云内容安全）配置的解析。
 *
 * 只给中国大陆的服务器（广州）配：用户改头像、昵称时先审再存。两个 AccessKey 都配了才启用；
 * 没启用时头像、昵称不经审核直接保存，启动时打一条提示。美国服务器不配。
 * 本文件不 import config/env.ts，单元测试不需要环境变量。
 */
import type { IGreenConfig } from '../shared/aliyun-green.js';
import { isAliyunRegionId } from './aliyun-region.js';

/** 默认的接入地域：华东2（上海），头像审核服务 profilePhotoCheck 在这里可用 */
export const DEFAULT_CONTENT_MODERATION_REGION = 'cn-shanghai';

/** 参与解析的环境变量；空字符串已在 env.ts 里转成 undefined */
export interface IContentModerationEnv {
  CONTENT_MODERATION_ACCESS_KEY_ID?: string | undefined;
  CONTENT_MODERATION_ACCESS_KEY_SECRET?: string | undefined;
  CONTENT_MODERATION_REGION?: string | undefined;
}

/**
 * 解析结果：成功时 config 为 null 表示未启用，warning 是启动时要打的一条提示（不含密钥）；失败时带一句说明，服务启动失败。
 */
export type ContentModerationResult =
  | { ok: true; config: IGreenConfig | null; warning: string | null }
  | { ok: false; message: string };

/**
 * 解析内容审核配置：地域写了就要合法（不管是否启用）；两个 AccessKey 都配了才启用，只配一个按未配置处理并给出提示。
 */
export function resolveContentModeration(input: IContentModerationEnv): ContentModerationResult {
  const region = input.CONTENT_MODERATION_REGION ?? DEFAULT_CONTENT_MODERATION_REGION;
  if (!isAliyunRegionId(region)) {
    return { ok: false, message: 'CONTENT_MODERATION_REGION 应形如 cn-shanghai' };
  }
  const accessKeyId = input.CONTENT_MODERATION_ACCESS_KEY_ID;
  const accessKeySecret = input.CONTENT_MODERATION_ACCESS_KEY_SECRET;
  if (accessKeyId === undefined || accessKeySecret === undefined) {
    const warning =
      accessKeyId === undefined && accessKeySecret === undefined
        ? '未配置 CONTENT_MODERATION_ACCESS_KEY_ID 与 CONTENT_MODERATION_ACCESS_KEY_SECRET：头像、昵称不经审核直接保存（中国大陆的服务器必须配置）。'
        : 'CONTENT_MODERATION_ACCESS_KEY_ID 与 CONTENT_MODERATION_ACCESS_KEY_SECRET 只配了一个，按未配置处理：头像、昵称不经审核直接保存。';
    return { ok: true, config: null, warning };
  }
  return { ok: true, config: { region, accessKeyId, accessKeySecret }, warning: null };
}
