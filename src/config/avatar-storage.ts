/**
 * 头像存储（阿里云 OSS）配置的解析。
 *
 * 头像放在 `{AVATAR_ENV}/{产品代号}/{Logto 用户 ID}/{uuid}.jpg`。广州服务器与 dev 共用默认的桶（广州），各用一个 RAM 用户，
 * 各自只能读写自己环境的文件夹；美国服务器用美国的桶，由 AVATAR_OSS_BUCKET、AVATAR_OSS_REGION、AVATAR_PUBLIC_BASE_URL 指定。
 * 两个 AccessKey 都配了才启用；没启用时换头像返回 503，注销时跳过删头像。
 * 本文件不 import config/env.ts，单元测试不需要环境变量。
 */
import type { IOssConfig } from '../shared/oss.js';
import { isAliyunRegionId } from './aliyun-region.js';

/** 头像所在的环境文件夹，由 hub 的配置决定，App 不传 */
export const AVATAR_ENVS = ['dev', 'prod'] as const;

/** 头像所在的环境文件夹 */
export type AvatarEnv = (typeof AVATAR_ENVS)[number];

/** 默认的桶名 */
export const DEFAULT_AVATAR_OSS_BUCKET = 'yado-avatars';

/** 默认的地域，不带 oss- 前缀 */
export const DEFAULT_AVATAR_OSS_REGION = 'cn-guangzhou';

/** 默认的头像公开访问地址（桶私有，只经这个 CDN 域名公开读） */
export const DEFAULT_AVATAR_PUBLIC_BASE_URL = 'https://avatar.yado1225.top';

/** 桶名规则：3～63 位小写字母、数字与 `-`，首尾不能是 `-` */
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** 已启用的头像存储配置；含 AccessKey Secret，不可整体写入日志 */
export interface IAvatarStorageConfig extends IOssConfig {
  /** 环境文件夹，所有头像路径的第一段 */
  env: AvatarEnv;
  /** 头像公开访问地址，不带末尾的 `/`；avatarUrl = 它 + `/` + 对象路径 */
  publicBaseUrl: string;
}

/** 参与解析的环境变量；空字符串已在 env.ts 里转成 undefined */
export interface IAvatarStorageEnv {
  AVATAR_OSS_ACCESS_KEY_ID?: string | undefined;
  AVATAR_OSS_ACCESS_KEY_SECRET?: string | undefined;
  AVATAR_ENV?: string | undefined;
  AVATAR_OSS_BUCKET?: string | undefined;
  AVATAR_OSS_REGION?: string | undefined;
  AVATAR_PUBLIC_BASE_URL?: string | undefined;
}

/**
 * 解析结果：成功时 storage 为 null 表示未启用，warning 是启动时要打的一条提示（不含密钥）；失败时带一句说明，服务启动失败。
 */
export type AvatarStorageResult =
  | { ok: true; storage: IAvatarStorageConfig | null; warning: string | null }
  | { ok: false; message: string };

/** 判断字符串是不是合法的环境文件夹名 */
function isAvatarEnv(value: string): value is AvatarEnv {
  return AVATAR_ENVS.some((item) => item === value);
}

/** 解析 http / https 的根地址并去掉末尾的 `/`；带查询串、锚点或格式不对时返回 null */
function normalizePublicBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.search !== '' || url.hash !== '') {
    return null;
  }
  return value.replace(/\/+$/, '');
}

/**
 * 解析头像存储配置。
 *
 * - 桶名、地域、公开地址、AVATAR_ENV 写了就要合法，否则启动失败（不管是否启用）；
 * - 两个 AccessKey 都配了才启用，此时 AVATAR_ENV 必填；只配一个按未配置处理并给出提示，照 LOGTO_M2M 的写法；
 * - 都没配：未启用，给出提示。
 */
export function resolveAvatarStorage(input: IAvatarStorageEnv): AvatarStorageResult {
  const bucket = input.AVATAR_OSS_BUCKET ?? DEFAULT_AVATAR_OSS_BUCKET;
  if (!BUCKET_PATTERN.test(bucket)) {
    return { ok: false, message: 'AVATAR_OSS_BUCKET 应为 3～63 位小写字母、数字与 -' };
  }
  const region = input.AVATAR_OSS_REGION ?? DEFAULT_AVATAR_OSS_REGION;
  if (!isAliyunRegionId(region)) {
    return { ok: false, message: 'AVATAR_OSS_REGION 应形如 cn-guangzhou，不带 oss- 前缀' };
  }
  const publicBaseUrl = normalizePublicBaseUrl(input.AVATAR_PUBLIC_BASE_URL ?? DEFAULT_AVATAR_PUBLIC_BASE_URL);
  if (publicBaseUrl === null) {
    return { ok: false, message: 'AVATAR_PUBLIC_BASE_URL 应为 http(s) 地址，不带查询串' };
  }
  const env = input.AVATAR_ENV;
  if (env !== undefined && !isAvatarEnv(env)) {
    return { ok: false, message: `AVATAR_ENV 只能是 ${AVATAR_ENVS.join(' 或 ')}` };
  }

  const accessKeyId = input.AVATAR_OSS_ACCESS_KEY_ID;
  const accessKeySecret = input.AVATAR_OSS_ACCESS_KEY_SECRET;
  if (accessKeyId === undefined || accessKeySecret === undefined) {
    const warning =
      accessKeyId === undefined && accessKeySecret === undefined
        ? '未配置 AVATAR_OSS_ACCESS_KEY_ID 与 AVATAR_OSS_ACCESS_KEY_SECRET：换头像返回 503，注销时跳过删头像。'
        : 'AVATAR_OSS_ACCESS_KEY_ID 与 AVATAR_OSS_ACCESS_KEY_SECRET 只配了一个，按未配置处理：换头像返回 503，注销时跳过删头像。';
    return { ok: true, storage: null, warning };
  }
  if (env === undefined) {
    return { ok: false, message: `配置了头像 OSS 的 AccessKey 时 AVATAR_ENV 必填（${AVATAR_ENVS.join(' 或 ')}）` };
  }
  return {
    ok: true,
    storage: { env, bucket, region, accessKeyId, accessKeySecret, publicBaseUrl },
    warning: null,
  };
}
