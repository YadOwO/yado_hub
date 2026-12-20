/**
 * 阿里云 OSS 的 V4 签名（OSS4-HMAC-SHA256）与头像用到的几种请求：上传文件（PutObject）、给审核服务的临时下载地址
 * （URL 里带 V4 签名的 GetObject）、列举文件（ListObjectsV2）、批量删除（DeleteMultipleObjects）。
 *
 * 不引入 OSS SDK，按阿里云文档「在 Header 中包含 V4 签名」「在 URL 中包含 V4 签名」自己实现；
 * 签名与请求构造都是纯函数，本文件不 import config/env.ts，配置与 fetch 由调用方传入，方便单独测试。
 * 发送请求、错误、XML 处理与按前缀删除是和腾讯云 COS 共用的，见 object-storage.ts。
 *
 * 安全：AccessKey Secret、签名、OSS 返回的错误正文（签名不对时里面有待签名串）都不能进日志或错误信息；
 * 临时下载地址里带签名，也不能写进日志。
 */
import { createHash, createHmac } from 'node:crypto';

import {
  assertDeleteBatchSize,
  assertDeleteSucceeded,
  buildDeleteObjectsBody,
  contentMd5,
  parseListBucketKeys,
  pickXmlText,
  sendStorageRequest,
  STORAGE_MAX_KEYS_PER_REQUEST,
  StorageRequestError,
  uriEncode,
  type IObjectListPage,
  type IObjectStore,
  type IPutObjectInput,
  type IStorageBucketConfig,
  type IStorageRequestOptions,
  type StorageOperation,
} from './object-storage.js';

/** V4 签名算法标识，表单字段 x-oss-signature-version 与 Authorization 头都用它 */
export const OSS_SIGNATURE_VERSION = 'OSS4-HMAC-SHA256';

/** 请求体不参与签名时 x-oss-content-sha256 与规范请求最后一行的固定值，OSS 只支持这一种 */
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

/** 签名范围里的服务名，固定为 oss */
const OSS_SERVICE = 'oss';

/** 签名范围的结尾，固定值 */
const OSS_REQUEST_TYPE = 'aliyun_v4_request';

/** 桶的外网访问域名（虚拟主机风格），例如 yado-avatars.oss-cn-guangzhou.aliyuncs.com */
export function ossBucketHost(bucket: string, region: string): string {
  return `${bucket}.oss-${region}.aliyuncs.com`;
}

/** 桶的外网访问地址，不带末尾的 `/` */
export function ossBucketUrl(config: Pick<IStorageBucketConfig, 'bucket' | 'region'>): string {
  return `https://${ossBucketHost(config.bucket, config.region)}`;
}

/** 签名用的 UTC 时间，ISO 8601 基本格式，例如 20231203T121212Z；x-oss-date 与待签名串都用它 */
export function formatOssDateTime(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/** 签名范围：`{YYYYMMDD}/{地域}/oss/aliyun_v4_request` */
export function ossCredentialScope(day: string, region: string): string {
  return `${day}/${region}/${OSS_SERVICE}/${OSS_REQUEST_TYPE}`;
}

/**
 * 推导签名密钥：以 `aliyun_v4` + AccessKey Secret 为初始密钥，依次对日期、地域、`oss`、`aliyun_v4_request` 做 HMAC-SHA256。
 *
 * @param day 签名日期，UTC 的 YYYYMMDD，必须与 x-oss-date 是同一天
 * @param region 地域，不带 oss- 前缀
 */
export function deriveOssSigningKey(accessKeySecret: string, day: string, region: string): Buffer {
  let key = Buffer.from(`aliyun_v4${accessKeySecret}`, 'utf8');
  for (const part of [day, region, OSS_SERVICE, OSS_REQUEST_TYPE]) {
    key = createHmac('sha256', key).update(part, 'utf8').digest();
  }
  return key;
}

/** 用签名密钥对待签名串做 HMAC-SHA256，输出小写十六进制 */
function signWithKey(signingKey: Buffer, stringToSign: string): string {
  return createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');
}

/** 按 V4 规则对规范请求算签名：拼出待签名串（版本、时间、范围、规范请求的 SHA-256），再用当天的签名密钥做 HMAC */
function computeOssSignature(config: IStorageBucketConfig, dateTime: string, scope: string, canonicalRequest: string): string {
  const stringToSign = [
    OSS_SIGNATURE_VERSION,
    dateTime,
    scope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');
  return signWithKey(deriveOssSigningKey(config.accessKeySecret, dateTime.slice(0, 8), config.region), stringToSign);
}

// MARK: - 请求头里的 V4 签名

/** 要签名的一个 HTTP 请求 */
export interface IOssRequestInput {
  /** HTTP 方法 */
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD';
  /** 对象路径，不以 `/` 开头；桶级请求（列举、批量删除）不传 */
  objectKey?: string;
  /** 查询参数，按发送顺序；值为空串时只发参数名（例如 `?delete`） */
  query: ReadonlyArray<readonly [string, string]>;
  /** 要发出去的请求头，名字用小写；x-oss-date、x-oss-content-sha256 与 Authorization 由签名补上，不要传 */
  headers: Readonly<Record<string, string>>;
  /** 签名时间 */
  date: Date;
}

/** 签好名、可以直接发送的请求 */
export interface IOssSignedRequest {
  /** 完整地址，查询串与签名时用的编码一致 */
  url: string;
  /** 全部请求头，含 Authorization */
  headers: Record<string, string>;
}

/** 查询参数编码后的一项；值为空时只有参数名 */
function encodeQueryPair([name, value]: readonly [string, string]): { name: string; text: string } {
  const encodedName = uriEncode(name, false);
  return { name: encodedName, text: value === '' ? encodedName : `${encodedName}=${uriEncode(value, false)}` };
}

/**
 * 规范请求：方法、规范 URI、规范查询串、规范请求头、附加头列表（不用，为空）、UNSIGNED-PAYLOAD，以换行连接。
 *
 * - 规范 URI：桶级请求是 `/{bucket}/`，对象请求是 `/{bucket}/{编码后的路径}`；
 * - 规范查询串：名与值分别编码，按编码后的名排序，没有值的只写名；
 * - 规范请求头：content-type、content-md5 与全部 x-oss-* 头，名小写、值去掉首尾空白、按名排序，每行以换行结尾，
 *   所以和后面的附加头列表之间会出现一个空行，这是协议要求的格式。
 */
export function buildOssCanonicalRequest(
  method: string,
  canonicalUri: string,
  query: ReadonlyArray<readonly [string, string]>,
  headers: Readonly<Record<string, string>>,
): string {
  const canonicalQuery = query
    .map(encodeQueryPair)
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .map((pair) => pair.text)
    .join('&');
  const canonicalHeaders = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value.trim()] as const)
    .filter(([name]) => name === 'content-type' || name === 'content-md5' || name.startsWith('x-oss-'))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${name}:${value}\n`)
    .join('');
  return [method, canonicalUri, canonicalQuery, canonicalHeaders, '', UNSIGNED_PAYLOAD].join('\n');
}

/**
 * 给一个请求签名：补上 x-oss-date、x-oss-content-sha256，按 V4 规则算出 Authorization。
 *
 * Authorization 形如 `OSS4-HMAC-SHA256 Credential={AccessKeyId}/{范围},Signature={签名}`，与官方 SDK 一致（逗号后不带空格）。
 */
export function signOssRequest(config: IStorageBucketConfig, input: IOssRequestInput): IOssSignedRequest {
  const dateTime = formatOssDateTime(input.date);
  const day = dateTime.slice(0, 8);
  const scope = ossCredentialScope(day, config.region);
  const headers: Record<string, string> = {
    ...input.headers,
    'x-oss-content-sha256': UNSIGNED_PAYLOAD,
    'x-oss-date': dateTime,
  };

  const encodedKey = input.objectKey === undefined ? '' : uriEncode(input.objectKey, true);
  const canonicalRequest = buildOssCanonicalRequest(input.method, `/${config.bucket}/${encodedKey}`, input.query, headers);
  const signature = computeOssSignature(config, dateTime, scope, canonicalRequest);
  headers.authorization = `${OSS_SIGNATURE_VERSION} Credential=${config.accessKeyId}/${scope},Signature=${signature}`;

  const queryString = input.query.map((pair) => encodeQueryPair(pair).text).join('&');
  return {
    url: `${ossBucketUrl(config)}/${encodedKey}${queryString === '' ? '' : `?${queryString}`}`,
    headers,
  };
}

// MARK: - 临时下载地址

/** 临时下载地址的有效期上限（秒）：OSS 规定 V4 签名的 URL 最长 7 天 */
const OSS_PRESIGN_MAX_EXPIRES_SECONDS = 7 * 24 * 3600;

/** 要生成带签名 URL 的请求 */
export interface IOssPresignInput {
  /** HTTP 方法 */
  method: IOssRequestInput['method'];
  /** 对象路径，不以 `/` 开头 */
  objectKey: string;
  /** 业务查询参数（签名用的 x-oss-* 参数由本函数补上），按发送顺序；值为空串时只发参数名 */
  query: ReadonlyArray<readonly [string, string]>;
  /** 使用这个 URL 时会带的请求头，名字用小写；只有 content-type、content-md5 与 x-oss-* 参与签名 */
  headers: Readonly<Record<string, string>>;
  /** 签名时间 */
  date: Date;
  /** 从签名时间起多少秒内有效，1 秒～7 天 */
  expiresSeconds: number;
}

/**
 * 生成带 V4 签名的 URL（在 URL 中包含签名）：拿到 URL 的一方不需要密钥就能在有效期内发这一个请求。
 *
 * 在业务查询参数后面补上 x-oss-signature-version、x-oss-date、x-oss-expires、x-oss-credential 并一起签名，
 * 最后加 x-oss-signature；不用 x-oss-additional-headers。地址里带签名，不能写进日志。
 *
 * @throws Error 有效期不在 1 秒～7 天之间，属于调用方的程序错误
 */
export function presignOssRequest(config: IStorageBucketConfig, input: IOssPresignInput): string {
  if (
    !Number.isInteger(input.expiresSeconds) ||
    input.expiresSeconds < 1 ||
    input.expiresSeconds > OSS_PRESIGN_MAX_EXPIRES_SECONDS
  ) {
    throw new Error('带签名 URL 的有效期应为 1 秒～7 天的整数秒');
  }
  const dateTime = formatOssDateTime(input.date);
  const day = dateTime.slice(0, 8);
  const scope = ossCredentialScope(day, config.region);
  const query: Array<readonly [string, string]> = [
    ...input.query,
    ['x-oss-signature-version', OSS_SIGNATURE_VERSION],
    ['x-oss-date', dateTime],
    ['x-oss-expires', String(input.expiresSeconds)],
    ['x-oss-credential', `${config.accessKeyId}/${scope}`],
  ];
  const encodedKey = uriEncode(input.objectKey, true);
  const canonicalRequest = buildOssCanonicalRequest(input.method, `/${config.bucket}/${encodedKey}`, query, input.headers);
  const signature = computeOssSignature(config, dateTime, scope, canonicalRequest);
  const queryString = [...query, ['x-oss-signature', signature] as const]
    .map((pair) => encodeQueryPair(pair).text)
    .join('&');
  return `${ossBucketUrl(config)}/${encodedKey}?${queryString}`;
}

/**
 * 生成 GetObject 的临时下载地址，给内容审核服务下载还没公开的头像；不签请求头。
 *
 * @param expiresSeconds 从 date 起多少秒内有效
 */
export function presignOssGetUrl(config: IStorageBucketConfig, objectKey: string, date: Date, expiresSeconds: number): string {
  return presignOssRequest(config, { method: 'GET', objectKey, query: [], headers: {}, date, expiresSeconds });
}

// MARK: - 上传、列举与删除

/**
 * 签名并发送一个 OSS 请求，返回 2xx 响应的正文。
 *
 * @throws StorageRequestError
 */
function sendOssRequest(
  config: IStorageBucketConfig,
  operation: StorageOperation,
  input: Omit<IOssRequestInput, 'date'>,
  body: string | Uint8Array | undefined,
  options: IStorageRequestOptions,
): Promise<string> {
  return sendStorageRequest(operation, input.method, (date) => signOssRequest(config, { ...input, date }), body, options);
}

/**
 * 上传一个文件：`PUT /{对象路径}`，带 Content-MD5，并用 x-oss-forbid-overwrite 禁止覆盖已有的同名文件。
 *
 * @throws StorageRequestError
 */
export async function putOssObject(
  config: IStorageBucketConfig,
  input: IPutObjectInput,
  options: IStorageRequestOptions = {},
): Promise<void> {
  const headers: Record<string, string> = {
    'content-type': input.contentType,
    'content-md5': contentMd5(input.body),
    'x-oss-forbid-overwrite': 'true',
  };
  if (input.cacheControl !== undefined) {
    headers['cache-control'] = input.cacheControl;
  }
  await sendOssRequest(
    config,
    'put_object',
    { method: 'PUT', objectKey: input.objectKey, query: [], headers },
    input.body,
    options,
  );
}

/**
 * 解析 ListObjectsV2 的响应 XML：每个 Contents 里的 Key、IsTruncated 与 NextContinuationToken。
 *
 * 请求不带 encoding-type，Key 是 XML 转义后的原文。IsTruncated 为 true 却没有翻页标记时视为解析失败，避免漏删。
 *
 * @throws Error 不是 ListBucketResult，或缺少 IsTruncated、翻页标记
 */
export function parseListObjectsV2Response(xml: string): IObjectListPage {
  const { keys, isTruncated } = parseListBucketKeys(xml);
  if (!isTruncated) {
    return { keys, nextCursor: null };
  }
  const token = pickXmlText(xml, 'NextContinuationToken');
  if (token === null) {
    throw new Error('IsTruncated 为 true 却没有 NextContinuationToken');
  }
  return { keys, nextCursor: token };
}

/**
 * 列出某个前缀下的一页文件：`GET /?list-type=2&prefix=…&max-keys=1000[&continuation-token=…]`。
 *
 * @param continuationToken 上一页的 NextContinuationToken；第一页传 null
 * @throws StorageRequestError
 */
export async function listOssObjectsPage(
  config: IStorageBucketConfig,
  prefix: string,
  continuationToken: string | null,
  options: IStorageRequestOptions = {},
): Promise<IObjectListPage> {
  const query: Array<readonly [string, string]> = [
    ['list-type', '2'],
    ['prefix', prefix],
    ['max-keys', String(STORAGE_MAX_KEYS_PER_REQUEST)],
  ];
  if (continuationToken !== null) {
    query.push(['continuation-token', continuationToken]);
  }
  const xml = await sendOssRequest(config, 'list_objects', { method: 'GET', query, headers: {} }, undefined, options);
  try {
    return parseListObjectsV2Response(xml);
  } catch (error) {
    throw new StorageRequestError('list_objects', `响应解析失败：${error instanceof Error ? error.message : 'UnknownError'}`);
  }
}

/**
 * 批量删除文件：`POST /?delete`，简单模式，带 Content-MD5。删除不存在的文件不算错误。
 *
 * 简单模式成功时没有正文；万一正文里出现 Error 元素，按失败处理，不当成删完了。
 *
 * @param keys 1～1000 个对象路径
 * @throws StorageRequestError
 */
export async function deleteOssObjects(
  config: IStorageBucketConfig,
  keys: readonly string[],
  options: IStorageRequestOptions = {},
): Promise<void> {
  assertDeleteBatchSize(keys);
  const body = buildDeleteObjectsBody(keys);
  const text = await sendOssRequest(
    config,
    'delete_objects',
    {
      method: 'POST',
      query: [['delete', '']],
      headers: { 'content-type': 'application/xml', 'content-md5': contentMd5(body) },
    },
    body,
    options,
  );
  assertDeleteSucceeded(text);
}

/** 把一个 OSS 桶包装成头像模块用的 IObjectStore */
export function createOssStore(config: IStorageBucketConfig): IObjectStore {
  return {
    putObject: (input, options) => putOssObject(config, input, options),
    presignGetUrl: (objectKey, date, expiresSeconds) => presignOssGetUrl(config, objectKey, date, expiresSeconds),
    listObjectsPage: (prefix, cursor, options) => listOssObjectsPage(config, prefix, cursor, options),
    deleteObjects: (keys, options) => deleteOssObjects(config, keys, options),
  };
}
