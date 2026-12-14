/**
 * 头像：换头像、注销时删掉用户的全部头像。
 *
 * 换头像由 hub 一手办完，App 只把 JPEG 交上来：
 * 存进对象存储（广州与 dev 是阿里云 OSS，美国是腾讯云 COS）→ （配了内容审核时）生成 5 分钟的临时下载地址交给阿里云审核
 * → 通过后写进 Logto → 删掉这个用户的旧头像。
 * 文件名是随机 UUID，审核通过、写进 Logto 之前没有任何人知道它的地址，所以没审过的图片不会被公开访问；
 * 审核没通过或中途失败时把刚存的文件删掉。
 *
 * 头像放在 `{环境}/{产品代号}/{Logto 用户 ID}/{uuid}.jpg`，每次都是新文件名；CDN 只缓存 1 天（见 AVATAR_CACHE_CONTROL），删掉的头像在 CDN 上最多还能看到 1 天。
 *
 * 本文件不 import config/env.ts 与数据库，存储配置、Logto、审核与记录由调用方传入，方便单独测试。
 * 日志只记用户 ID、产品、步骤、状态码或错误名与审核结论，不记图片地址、签名与密钥。
 */
import { randomUUID } from 'node:crypto';

import type { IAvatarStorageConfig } from '../../config/avatar-storage.js';
import { PRODUCT_CODES, type ProductCode } from '../../config/products.js';
import { ContentModerationError, type IModerationVerdict } from '../../shared/aliyun-green.js';
import {
  accountDeleted,
  accountDeletionFailed,
  badRequest,
  contentModerationUnavailable,
  contentRejected,
  errorName,
  payloadTooLarge,
  profileUpdateFailed,
} from '../../shared/errors.js';
import { createCosStore } from '../../shared/cos.js';
import type { ILogtoManagementClient } from '../../shared/logto-management.js';
import {
  deleteObjectsWithPrefix,
  STORAGE_REQUEST_TIMEOUT_MS,
  StorageRequestError,
  uriEncode,
  type IObjectStore,
  type IStorageRequestOptions,
} from '../../shared/object-storage.js';
import { createOssStore } from '../../shared/oss.js';
import type { AvatarChangedDTO } from './schemas.js';

/** 头像只接受 JPEG，App 上传前统一转成 JPEG */
export const AVATAR_CONTENT_TYPE = 'image/jpeg';

/** 头像文件大小上限：1 MiB */
export const AVATAR_MAX_BYTES = 1_048_576;

/**
 * 头像文件的 Cache-Control：缓存 1 天。每次都是新文件名、内容不会变，本可以缓存很久；
 * 但删掉的头像（换掉的旧头像、注销用户的头像）在 CDN 缓存里还能按旧地址打开，缓存时间就是删了之后还能看到的最长时间。
 */
export const AVATAR_CACHE_CONTROL = 'public, max-age=86400';

/** 给审核服务的临时下载地址的有效期（秒）；审核服务要在 3 秒内下载完，5 分钟足够 */
export const AVATAR_MODERATION_URL_TTL_SECONDS = 300;

/** 注销失败时 details.step 的取值，表示卡在删头像这一步 */
export const AVATAR_DELETION_STEP = 'avatars';

/**
 * 删头像整步（各产品的列举与删除合计）的时限（毫秒）。
 *
 * 单个存储请求最多 10 秒，但一步里至少有「每个产品列一次 + 有文件时删一次」好几个请求，逐个 10 秒会让注销总时长超过
 * nginx 的 60 秒；所以整步再设一个总时限，和下游服务、Logto 合起来最坏约 58 秒，见 account/deletion.ts。
 */
export const AVATAR_DELETION_TOTAL_TIMEOUT_MS = 8_000;

/**
 * 换头像后删旧头像整步（各产品的列举与删除合计）的时限（毫秒）。
 *
 * 删旧头像时 Logto 里已经写好新头像，这一步不能把请求拖过 nginx 的 60 秒读超时（否则 App 收到 504 会重试、再上传再审核）；
 * 最坏约：存文件 10 秒 + 审核 12 秒 + Logto 取 token 与 PATCH 20 秒 + 删旧头像 8 秒 ≈ 50 秒。
 * 到时限后剩下的请求立即失败，只记日志，这次换头像仍算成功。
 */
export const AVATAR_CLEANUP_TOTAL_TIMEOUT_MS = 8_000;

/**
 * 能用作头像路径的用户 ID：只含字母、数字、`_`、`-`，1～128 位。
 * 不满足时不让换头像，避免 `/`、`..` 之类的字符让路径跑到别人的文件夹里。
 */
const AVATAR_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** JPEG 文件开头的三个字节（SOI 标记加下一个标记的 0xFF） */
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

/** 判断用户 ID 能不能用作头像路径的一段 */
export function isValidAvatarUserId(userId: string): boolean {
  return AVATAR_USER_ID_PATTERN.test(userId);
}

/** 用户在某个产品下的头像文件夹，以 `/` 结尾，例如 `dev/yadoa/abc123/` */
export function avatarUserFolder(storage: Pick<IAvatarStorageConfig, 'env'>, product: ProductCode, userId: string): string {
  return `${storage.env}/${product}/${userId}/`;
}

/** 按配置选阿里云 OSS 或腾讯云 COS */
export function avatarObjectStore(storage: IAvatarStorageConfig): IObjectStore {
  return storage.provider === 'tencent-cos' ? createCosStore(storage) : createOssStore(storage);
}

/** 判断文件内容是不是 JPEG（只看开头的标记，图片能不能解码交给审核服务和 App） */
export function isJpeg(bytes: Uint8Array): boolean {
  return JPEG_MAGIC.every((byte, index) => bytes[index] === byte);
}

/** 换头像用到的外部能力，由调用方接上配置、Logto、审核服务与数据库 */
export interface IAvatarChangeDeps {
  /** 头像存储配置 */
  storage: IAvatarStorageConfig;
  /** 写 Logto 资料 */
  logto: Pick<ILogtoManagementClient, 'updateUserProfile'>;
  /** 审一张图片；null 表示这台服务器不审（美国服务器、dev 没配审核时） */
  moderate: ((imageUrl: string, dataId: string) => Promise<IModerationVerdict>) | null;
  /** 记下一次审核结论（合规记录） */
  recordModeration: (verdict: IModerationVerdict) => Promise<void>;
  /** 用户是否已在注销名单里：鉴权通过之后用户可能从另一台设备发起了注销，存完文件后要再确认一次 */
  isUserDeleted: () => Promise<boolean>;
  /** 存储请求的可选项，测试时注入假 fetch 与固定时间 */
  storageRequest?: IStorageRequestOptions;
  /** 生成文件名，默认随机 UUID */
  uuid?: () => string;
}

/** 写一条换头像的日志：只有事件名、用户 ID、产品与可公开的字段 */
function logAvatar(level: 'log' | 'error', fields: Record<string, unknown>): void {
  console[level](JSON.stringify(fields));
}

/** 删掉刚存进去的文件；失败只记日志（文件名没人知道，留着也不会被访问到） */
async function deleteQuietly(
  deps: IAvatarChangeDeps,
  key: string,
  context: { userId: string; product: ProductCode },
): Promise<void> {
  try {
    await avatarObjectStore(deps.storage).deleteObjects([key], deps.storageRequest);
  } catch (error) {
    logAvatar('error', { event: 'avatar_discard_failed', ...context, ...describeFailure(error) });
  }
}

/**
 * 删掉这个用户在各产品文件夹里除 keepKey 以外的头像（换头像后旧的就没人引用了）；失败只记日志，不影响这次换头像。
 */
async function removeOldAvatars(deps: IAvatarChangeDeps, userId: string, keepKey: string): Promise<void> {
  const store = avatarObjectStore(deps.storage);
  const deadline = AbortSignal.timeout(AVATAR_CLEANUP_TOTAL_TIMEOUT_MS);
  /** 各产品的列举与删除共用一个总时限；调用方另传了 signal 时两者任一中止都停下 */
  const requestOptions: IStorageRequestOptions = {
    ...deps.storageRequest,
    signal: deps.storageRequest?.signal === undefined ? deadline : AbortSignal.any([deadline, deps.storageRequest.signal]),
  };
  for (const product of PRODUCT_CODES) {
    const folder = avatarUserFolder(deps.storage, product, userId);
    try {
      let cursor: string | null = null;
      do {
        const page = await store.listObjectsPage(folder, cursor, requestOptions);
        const staleKeys = page.keys.filter((key) => key.startsWith(folder) && key !== keepKey);
        if (staleKeys.length > 0) {
          await store.deleteObjects(staleKeys, requestOptions);
        }
        cursor = page.nextCursor;
      } while (cursor !== null);
    } catch (error) {
      logAvatar('error', { event: 'avatar_cleanup_failed', userId, product, ...describeFailure(error) });
    }
  }
}

/**
 * 换头像：校验 → 存进对象存储 → 审核（配了时）→ 写进 Logto → 删旧头像。
 *
 * 同一用户的两次换头像不能并发（后完成的那次删旧头像时会删掉先完成那次的文件），由调用方按用户串行。
 *
 * @throws 400 BAD_REQUEST：用户 ID 不能用作路径、文件为空或不是 JPEG
 * @throws 403 ACCOUNT_DELETED：用户已在注销名单里，文件已删
 * @throws 413 PAYLOAD_TOO_LARGE：超过 1 MiB
 * @throws 422 CONTENT_REJECTED（details.field 为 avatar）：审核没通过，文件已删
 * @throws 502 CONTENT_MODERATION_UNAVAILABLE：调审核服务失败，文件已删
 * @throws 502 PROFILE_UPDATE_FAILED：存文件或写 Logto 失败
 */
export async function changeAvatar(
  deps: IAvatarChangeDeps,
  product: ProductCode,
  userId: string,
  jpeg: Uint8Array,
): Promise<AvatarChangedDTO> {
  if (!isValidAvatarUserId(userId)) {
    throw badRequest('当前账号的用户 ID 不能用作头像路径');
  }
  if (jpeg.length > AVATAR_MAX_BYTES) {
    throw payloadTooLarge('头像不能超过 1 MiB');
  }
  if (jpeg.length === 0 || !isJpeg(jpeg)) {
    throw badRequest('头像只接受 JPEG 图片');
  }

  const id = (deps.uuid?.() ?? randomUUID()).toLowerCase();
  const key = `${avatarUserFolder(deps.storage, product, userId)}${id}.jpg`;
  const avatarUrl = `${deps.storage.publicBaseUrl}/${uriEncode(key, true)}`;
  const context = { userId, product };
  const store = avatarObjectStore(deps.storage);

  try {
    await store.putObject(
      { objectKey: key, body: jpeg, contentType: AVATAR_CONTENT_TYPE, cacheControl: AVATAR_CACHE_CONTROL },
      deps.storageRequest,
    );
  } catch (error) {
    logAvatar('error', { event: 'avatar_change_failed', step: 'put', ...context, ...describeFailure(error) });
    throw profileUpdateFailed();
  }

  try {
    // 注销先写注销名单再删头像：这里没查到时，注销列举头像一定在上面存完文件之后，会把它一起删掉
    if (await deps.isUserDeleted()) {
      throw accountDeleted();
    }
    if (deps.moderate !== null) {
      const now = deps.storageRequest?.now?.() ?? new Date();
      const imageUrl = store.presignGetUrl(key, now, AVATAR_MODERATION_URL_TTL_SECONDS);
      let verdict: IModerationVerdict;
      try {
        verdict = await deps.moderate(imageUrl, id);
      } catch (error) {
        logAvatar('error', { event: 'avatar_change_failed', step: 'moderation', ...context, ...describeFailure(error) });
        throw contentModerationUnavailable();
      }
      await deps.recordModeration(verdict);
      logAvatar('log', {
        event: 'avatar_moderated',
        ...context,
        isAllowed: verdict.isAllowed,
        riskLevel: verdict.riskLevel,
        labels: verdict.labels,
        requestId: verdict.requestId,
      });
      if (!verdict.isAllowed) {
        throw contentRejected('avatar');
      }
    }
    await deps.logto.updateUserProfile(userId, { avatar: avatarUrl });
  } catch (error) {
    await deleteQuietly(deps, key, context);
    throw error;
  }

  await removeOldAvatars(deps, userId, key);
  logAvatar('log', { event: 'avatar_changed', ...context, isModerated: deps.moderate !== null });
  return { avatarUrl };
}

/** 删头像的可选项，测试时注入假 fetch、更短的超时与固定时间 */
export interface IAvatarDeletionOptions {
  /** 发请求用的 fetch，默认是全局 fetch */
  fetch?: typeof fetch;
  /** 单个存储请求的超时（毫秒），默认 10 秒 */
  requestTimeoutMs?: number;
  /** 整步的时限（毫秒），默认 AVATAR_DELETION_TOTAL_TIMEOUT_MS */
  totalTimeoutMs?: number;
  /** 签名时间，默认当前时间 */
  now?: () => Date;
}

/** 从捕获的异常中取出可安全写入日志的说明：存储、审核请求失败带操作与说明，其他只带错误名 */
function describeFailure(error: unknown): Record<string, string> {
  if (error instanceof StorageRequestError) {
    return { operation: error.operation, detail: error.detail };
  }
  if (error instanceof ContentModerationError) {
    return { operation: error.action, detail: error.detail };
  }
  return { error: errorName(error) };
}

/**
 * 删掉用户在本环境下各产品文件夹里的全部头像，返回删除的文件数；已经没有文件时返回 0，可以重复调用。
 *
 * 按 PRODUCT_CODES 依次处理 `{环境}/{代号}/{用户 ID}/`：列出、批量删除，按页翻完。
 * 用户 ID 不能用作头像路径时直接返回 0：这样的用户换不了头像，不会有文件，也不能拿它拼前缀。
 * 日志只记用户 ID、产品、操作、状态码或错误名，不记签名与密钥。
 *
 * @throws 502 ACCOUNT_DELETION_FAILED（details.step 为 avatars）：任何一个存储请求失败或超时
 */
export async function deleteUserAvatars(
  storage: IAvatarStorageConfig,
  userId: string,
  options: IAvatarDeletionOptions = {},
): Promise<number> {
  if (!isValidAvatarUserId(userId)) {
    return 0;
  }
  const deadline = AbortSignal.timeout(options.totalTimeoutMs ?? AVATAR_DELETION_TOTAL_TIMEOUT_MS);
  const requestOptions = {
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.now === undefined ? {} : { now: options.now }),
    timeoutMs: options.requestTimeoutMs ?? STORAGE_REQUEST_TIMEOUT_MS,
    signal: deadline,
  };

  const store = avatarObjectStore(storage);
  let deletedCount = 0;
  for (const product of PRODUCT_CODES) {
    try {
      deletedCount += await deleteObjectsWithPrefix(store, avatarUserFolder(storage, product, userId), requestOptions);
    } catch (error) {
      console.error(JSON.stringify({ event: 'avatar_deletion_failed', userId, product, ...describeFailure(error) }));
      throw accountDeletionFailed(AVATAR_DELETION_STEP);
    }
  }
  return deletedCount;
}
