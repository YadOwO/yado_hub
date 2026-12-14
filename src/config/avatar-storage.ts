/**
 * 头像存储配置的解析：阿里云 OSS（广州服务器与 dev）或腾讯云 COS（美国服务器）。
 *
 * 头像放在 `{AVATAR_ENV}/{产品代号}/{Logto 用户 ID}/{uuid}.jpg`。
 * - 广州服务器与 dev 用阿里云（AVATAR_STORAGE 不写或写 aliyun-oss），共用默认的桶 yado-avatars（广州），各用一个 RAM 用户，
 *   各自只能读写自己环境的文件夹；
 * - 美国服务器用腾讯云（AVATAR_STORAGE=tencent-cos），桶与地域必填，公开地址默认是桶的默认域名。
 * 两个 AccessKey 都配了才启用；没启用时换头像返回 503，注销时跳过删头像。
 * 本文件不 import config/env.ts，单元测试不需要环境变量。
 */
import type { IStorageBucketConfig } from '../shared/object-storage.js';
import { isAliyunRegionId } from './aliyun-region.js';

/** 头像所在的环境文件夹，由 hub 的配置决定，App 不传 */
export const AVATAR_ENVS = ['dev', 'prod'] as const;

/** 头像所在的环境文件夹 */
export type AvatarEnv = (typeof AVATAR_ENVS)[number];

/** 支持的头像存储：阿里云 OSS、腾讯云 COS */
export const AVATAR_STORAGE_PROVIDERS = ['aliyun-oss', 'tencent-cos'] as const;

/** 头像存储服务商 */
export type AvatarStorageProvider = (typeof AVATAR_STORAGE_PROVIDERS)[number];

/** 阿里云默认的桶名 */
export const DEFAULT_AVATAR_OSS_BUCKET = 'yado-avatars';

/** 阿里云默认的地域，不带 oss- 前缀 */
export const DEFAULT_AVATAR_OSS_REGION = 'cn-guangzhou';

/** 阿里云默认的头像公开访问地址（桶私有，只经这个 CDN 域名公开读） */
export const DEFAULT_AVATAR_OSS_PUBLIC_BASE_URL = 'https://avatar.yado1225.top';

/** 阿里云桶名规则：3～63 位小写字母、数字与 `-`，首尾不能是 `-` */
const OSS_BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** 腾讯云桶名规则：`{名字}-{APPID}`，名字只有小写字母、数字与 `-` 且首尾不是 `-`，APPID 是数字；总长由访问域名不超过 60 个字符限制 */
const COS_BUCKET_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-\d{5,}$/;

/** 腾讯云地域 ID：形如 na-siliconvalley、ap-guangzhou */
const COS_REGION_PATTERN = /^[a-z]+(?:-[a-z0-9]+)+$/;

/** 腾讯云访问域名的长度上限（文档：完整请求域名最多 60 个字符） */
const COS_HOST_MAX_LENGTH = 60;

/** 已启用的头像存储配置；含 AccessKey Secret，不可整体写入日志 */
export interface IAvatarStorageConfig extends IStorageBucketConfig {
  /** 存储服务商 */
  provider: AvatarStorageProvider;
  /** 环境文件夹，所有头像路径的第一段 */
  env: AvatarEnv;
  /** 头像公开访问地址，不带末尾的 `/`；avatarUrl = 它 + `/` + 对象路径 */
  publicBaseUrl: string;
}

/** 参与解析的环境变量；空字符串已在 env.ts 里转成 undefined */
export interface IAvatarStorageEnv {
  AVATAR_STORAGE?: string | undefined;
  AVATAR_ACCESS_KEY_ID?: string | undefined;
  AVATAR_ACCESS_KEY_SECRET?: string | undefined;
  AVATAR_ENV?: string | undefined;
  AVATAR_BUCKET?: string | undefined;
  AVATAR_REGION?: string | undefined;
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

/** 判断字符串是不是支持的存储服务商 */
function isAvatarStorageProvider(value: string): value is AvatarStorageProvider {
  return AVATAR_STORAGE_PROVIDERS.some((item) => item === value);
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

/** 桶、地域与默认公开地址的解析结果 */
type BucketResult =
  | { ok: true; bucket: string; region: string; defaultPublicBaseUrl: string }
  | { ok: false; message: string };

/** 阿里云：桶名、地域可省略（用广州的默认值），写了就要合法 */
function resolveOssBucket(input: IAvatarStorageEnv): BucketResult {
  const bucket = input.AVATAR_BUCKET ?? DEFAULT_AVATAR_OSS_BUCKET;
  if (!OSS_BUCKET_PATTERN.test(bucket)) {
    return { ok: false, message: 'AVATAR_BUCKET 应为 3～63 位小写字母、数字与 -' };
  }
  const region = input.AVATAR_REGION ?? DEFAULT_AVATAR_OSS_REGION;
  if (!isAliyunRegionId(region)) {
    return { ok: false, message: 'AVATAR_REGION 应形如 cn-guangzhou，不带 oss- 前缀' };
  }
  return { ok: true, bucket, region, defaultPublicBaseUrl: DEFAULT_AVATAR_OSS_PUBLIC_BASE_URL };
}

/** 腾讯云：桶名（带 APPID）与地域必填；公开地址默认是桶的默认域名 */
function resolveCosBucket(input: IAvatarStorageEnv): BucketResult {
  const bucket = input.AVATAR_BUCKET;
  const region = input.AVATAR_REGION;
  if (bucket === undefined || region === undefined) {
    return { ok: false, message: 'AVATAR_STORAGE=tencent-cos 时 AVATAR_BUCKET、AVATAR_REGION 必填' };
  }
  if (!COS_BUCKET_PATTERN.test(bucket)) {
    return { ok: false, message: 'AVATAR_BUCKET 应形如 yado-avatars-1250000000（名字-APPID）' };
  }
  if (!COS_REGION_PATTERN.test(region)) {
    return { ok: false, message: 'AVATAR_REGION 应形如 na-siliconvalley' };
  }
  const host = `${bucket}.cos.${region}.myqcloud.com`;
  if (host.length > COS_HOST_MAX_LENGTH) {
    return { ok: false, message: `AVATAR_BUCKET 太长：访问域名 ${host} 超过 ${COS_HOST_MAX_LENGTH} 个字符` };
  }
  return { ok: true, bucket, region, defaultPublicBaseUrl: `https://${host}` };
}

/**
 * 解析头像存储配置。
 *
 * - AVATAR_STORAGE 不写按 aliyun-oss；桶名、地域、公开地址、AVATAR_ENV 写了就要合法，否则启动失败（不管是否启用）；
 * - 两个 AccessKey 都配了才启用，此时 AVATAR_ENV 必填；只配一个按未配置处理并给出提示，照 LOGTO_M2M 的写法；
 * - 都没配：未启用，给出提示。
 */
export function resolveAvatarStorage(input: IAvatarStorageEnv): AvatarStorageResult {
  const provider = input.AVATAR_STORAGE ?? 'aliyun-oss';
  if (!isAvatarStorageProvider(provider)) {
    return { ok: false, message: `AVATAR_STORAGE 只能是 ${AVATAR_STORAGE_PROVIDERS.join(' 或 ')}` };
  }
  const location = provider === 'tencent-cos' ? resolveCosBucket(input) : resolveOssBucket(input);
  if (!location.ok) {
    return location;
  }
  const publicBaseUrl = normalizePublicBaseUrl(input.AVATAR_PUBLIC_BASE_URL ?? location.defaultPublicBaseUrl);
  if (publicBaseUrl === null) {
    return { ok: false, message: 'AVATAR_PUBLIC_BASE_URL 应为 http(s) 地址，不带查询串' };
  }
  const env = input.AVATAR_ENV;
  if (env !== undefined && !isAvatarEnv(env)) {
    return { ok: false, message: `AVATAR_ENV 只能是 ${AVATAR_ENVS.join(' 或 ')}` };
  }

  const accessKeyId = input.AVATAR_ACCESS_KEY_ID;
  const accessKeySecret = input.AVATAR_ACCESS_KEY_SECRET;
  if (accessKeyId === undefined || accessKeySecret === undefined) {
    const warning =
      accessKeyId === undefined && accessKeySecret === undefined
        ? '未配置 AVATAR_ACCESS_KEY_ID 与 AVATAR_ACCESS_KEY_SECRET：换头像返回 503，注销时跳过删头像。'
        : 'AVATAR_ACCESS_KEY_ID 与 AVATAR_ACCESS_KEY_SECRET 只配了一个，按未配置处理：换头像返回 503，注销时跳过删头像。';
    return { ok: true, storage: null, warning };
  }
  if (env === undefined) {
    return { ok: false, message: `配置了头像存储的 AccessKey 时 AVATAR_ENV 必填（${AVATAR_ENVS.join(' 或 ')}）` };
  }
  return {
    ok: true,
    storage: {
      provider,
      env,
      bucket: location.bucket,
      region: location.region,
      accessKeyId,
      accessKeySecret,
      publicBaseUrl,
    },
    warning: null,
  };
}
