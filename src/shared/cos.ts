/**
 * 腾讯云 COS 的签名（q-sign-algorithm=sha1）与头像用到的几种请求：上传文件（PUT Object）、临时下载地址
 * （URL 里带签名的 GET Object）、列举文件（GET Bucket）、批量删除（DELETE Multiple Objects）。美国服务器用。
 *
 * 不引入 COS SDK，按腾讯云文档「请求签名」自己实现，与官方 Go SDK（cos-go-sdk-v5 的 auth.go）的算法一致；
 * 签名是纯函数，本文件不 import config/env.ts，配置与 fetch 由调用方传入，方便单独测试。
 * 发送请求、错误、XML 处理与按前缀删除和阿里云 OSS 共用，见 object-storage.ts。
 *
 * 安全：SecretKey、签名、COS 返回的错误正文都不能进日志或错误信息；临时下载地址里带签名，也不能写进日志。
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
  type ISignedStorageRequest,
  type IStorageBucketConfig,
  type IStorageRequestOptions,
  type StorageOperation,
} from './object-storage.js';

/** 签名算法，COS 只支持 sha1 */
const COS_SIGN_ALGORITHM = 'sha1';

/** 签名生效时间往前放的秒数，容忍本机时钟比 COS 快一点 */
const COS_SIGN_CLOCK_SKEW_SECONDS = 60;

/** 普通请求的签名有效期（秒），只用于这一次请求，签完马上发 */
const COS_REQUEST_SIGN_TTL_SECONDS = 900;

/** 临时下载地址的有效期上限（秒），和 OSS 一样定 7 天 */
const COS_PRESIGN_MAX_EXPIRES_SECONDS = 7 * 24 * 3600;

/** 桶的默认访问域名，例如 yado-avatars-1250000000.cos.na-siliconvalley.myqcloud.com */
export function cosBucketHost(bucket: string, region: string): string {
  return `${bucket}.cos.${region}.myqcloud.com`;
}

/** 桶的访问地址，不带末尾的 `/` */
export function cosBucketUrl(config: Pick<IStorageBucketConfig, 'bucket' | 'region'>): string {
  return `https://${cosBucketHost(config.bucket, config.region)}`;
}

/** 要签名的一个请求 */
export interface ICosSignInput {
  /** HTTP 方法，大小写都行，签名时转小写 */
  method: string;
  /** 请求路径，以 `/` 开头、不做编码，例如 `/prod/yadoa/u1/a.jpg`；桶级请求是 `/` */
  pathname: string;
  /** 参与签名的查询参数；值为空串时只有参数名（例如 `?delete`） */
  query: ReadonlyArray<readonly [string, string]>;
  /** 参与签名的请求头，必须含 host */
  headers: Readonly<Record<string, string>>;
  /** 签名生效时间（Unix 秒） */
  startSeconds: number;
  /** 签名失效时间（Unix 秒） */
  endSeconds: number;
}

/**
 * 把查询参数或请求头整理成签名用的格式：名编码后转小写、值编码，按名排序，`名=值` 用 `&` 连接；
 * 同时返回参与签名的名单（`;` 连接）。
 */
function formatSignPairs(pairs: ReadonlyArray<readonly [string, string]>): { text: string; list: string } {
  const encoded = pairs
    .map(([name, value]) => [uriEncode(name, false).toLowerCase(), uriEncode(value, false)] as const)
    .sort(([leftName, leftValue], [rightName, rightValue]) =>
      leftName === rightName ? (leftValue < rightValue ? -1 : 1) : leftName < rightName ? -1 : 1,
    );
  return {
    text: encoded.map(([name, value]) => `${name}=${value}`).join('&'),
    list: encoded.map(([name]) => name).join(';'),
  };
}

/**
 * 算出 COS 签名的各个字段（按发送顺序）：
 *
 * - KeyTime = `{生效};{失效}`，SignKey = HMAC-SHA1(SecretKey, KeyTime) 的十六进制；
 * - HttpString = `{小写方法}\n{路径}\n{查询参数}\n{请求头}\n`；
 * - StringToSign = `sha1\n{KeyTime}\n{SHA1(HttpString) 的十六进制}\n`；
 * - Signature = HMAC-SHA1(SignKey 的十六进制串, StringToSign) 的十六进制。
 */
export function cosSignatureFields(
  config: Pick<IStorageBucketConfig, 'accessKeyId' | 'accessKeySecret'>,
  input: ICosSignInput,
): Array<readonly [string, string]> {
  const keyTime = `${input.startSeconds};${input.endSeconds}`;
  const signKey = createHmac('sha1', config.accessKeySecret).update(keyTime, 'utf8').digest('hex');
  const parameters = formatSignPairs(input.query);
  const headers = formatSignPairs(Object.entries(input.headers));
  const httpString = `${input.method.toLowerCase()}\n${input.pathname}\n${parameters.text}\n${headers.text}\n`;
  const stringToSign = `${COS_SIGN_ALGORITHM}\n${keyTime}\n${createHash('sha1').update(httpString, 'utf8').digest('hex')}\n`;
  const signature = createHmac('sha1', signKey).update(stringToSign, 'utf8').digest('hex');
  return [
    ['q-sign-algorithm', COS_SIGN_ALGORITHM],
    ['q-ak', config.accessKeyId],
    ['q-sign-time', keyTime],
    ['q-key-time', keyTime],
    ['q-header-list', headers.list],
    ['q-url-param-list', parameters.list],
    ['q-signature', signature],
  ];
}

/**
 * Authorization 头的值：签名字段原样以 `名=值` 用 `&` 连接，
 * 形如 `q-sign-algorithm=sha1&q-ak=…&q-sign-time=…&q-key-time=…&q-header-list=…&q-url-param-list=…&q-signature=…`。
 */
export function buildCosAuthorization(
  config: Pick<IStorageBucketConfig, 'accessKeyId' | 'accessKeySecret'>,
  input: ICosSignInput,
): string {
  return cosSignatureFields(config, input)
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
}

/** 查询参数拼进地址：名与值编码，值为空时只写名 */
function buildQueryString(query: ReadonlyArray<readonly [string, string]>): string {
  return query
    .map(([name, value]) => (value === '' ? uriEncode(name, false) : `${uriEncode(name, false)}=${uriEncode(value, false)}`))
    .join('&');
}

/** 要发送的一个 COS 请求 */
interface ICosRequestInput {
  /** HTTP 方法 */
  method: 'GET' | 'PUT' | 'POST';
  /** 对象路径，不以 `/` 开头；桶级请求（列举、批量删除）不传 */
  objectKey?: string;
  /** 查询参数，全部参与签名 */
  query: ReadonlyArray<readonly [string, string]>;
  /** 要发出去的请求头，名字用小写；全部参与签名，host 与 Authorization 由签名补上，不要传 */
  headers: Readonly<Record<string, string>>;
}

/**
 * 给一个请求签名：请求头与查询参数全部参与签名（另加 host），签名有效期从签名时间前 60 秒到后 15 分钟。
 */
export function signCosRequest(config: IStorageBucketConfig, input: ICosRequestInput, date: Date): ISignedStorageRequest {
  const host = cosBucketHost(config.bucket, config.region);
  const nowSeconds = Math.floor(date.getTime() / 1000);
  const authorization = buildCosAuthorization(config, {
    method: input.method,
    pathname: `/${input.objectKey ?? ''}`,
    query: input.query,
    headers: { ...input.headers, host },
    startSeconds: nowSeconds - COS_SIGN_CLOCK_SKEW_SECONDS,
    endSeconds: nowSeconds + COS_REQUEST_SIGN_TTL_SECONDS,
  });
  const encodedKey = input.objectKey === undefined ? '' : uriEncode(input.objectKey, true);
  const queryString = buildQueryString(input.query);
  return {
    url: `https://${host}/${encodedKey}${queryString === '' ? '' : `?${queryString}`}`,
    headers: { ...input.headers, authorization },
  };
}

/**
 * 生成 GET Object 的临时下载地址：签名放在查询串里（只签 host），拿到地址的一方在有效期内不需要密钥就能下载。
 * 地址里带签名，不能写进日志。
 *
 * @param expiresSeconds 从 date 起多少秒内有效，1 秒～7 天
 * @throws Error 有效期不在 1 秒～7 天之间，属于调用方的程序错误
 */
export function presignCosGetUrl(config: IStorageBucketConfig, objectKey: string, date: Date, expiresSeconds: number): string {
  if (!Number.isInteger(expiresSeconds) || expiresSeconds < 1 || expiresSeconds > COS_PRESIGN_MAX_EXPIRES_SECONDS) {
    throw new Error('带签名 URL 的有效期应为 1 秒～7 天的整数秒');
  }
  const host = cosBucketHost(config.bucket, config.region);
  const nowSeconds = Math.floor(date.getTime() / 1000);
  const fields = cosSignatureFields(config, {
    method: 'GET',
    pathname: `/${objectKey}`,
    query: [],
    headers: { host },
    startSeconds: nowSeconds - COS_SIGN_CLOCK_SKEW_SECONDS,
    endSeconds: nowSeconds + expiresSeconds,
  });
  // 签名字段放进查询串，值要编码（q-sign-time 里的 `;` 编成 %3B）；空值也写 `名=`
  const queryString = fields.map(([name, value]) => `${name}=${uriEncode(value, false)}`).join('&');
  return `https://${host}/${uriEncode(objectKey, true)}?${queryString}`;
}

/**
 * 签名并发送一个 COS 请求，返回 2xx 响应的正文。
 *
 * @throws StorageRequestError
 */
function sendCosRequest(
  config: IStorageBucketConfig,
  operation: StorageOperation,
  input: ICosRequestInput,
  body: string | Uint8Array | undefined,
  options: IStorageRequestOptions,
): Promise<string> {
  return sendStorageRequest(operation, input.method, (date) => signCosRequest(config, input, date), body, options);
}

/**
 * 上传一个文件：`PUT /{对象路径}`，带 Content-MD5，并用 x-cos-forbid-overwrite 禁止覆盖已有的同名文件
 * （桶不能开版本控制，开了这个头就不起作用）。
 *
 * @throws StorageRequestError
 */
export async function putCosObject(
  config: IStorageBucketConfig,
  input: IPutObjectInput,
  options: IStorageRequestOptions = {},
): Promise<void> {
  const headers: Record<string, string> = {
    'content-type': input.contentType,
    'content-md5': contentMd5(input.body),
    'x-cos-forbid-overwrite': 'true',
  };
  if (input.cacheControl !== undefined) {
    headers['cache-control'] = input.cacheControl;
  }
  await sendCosRequest(config, 'put_object', { method: 'PUT', objectKey: input.objectKey, query: [], headers }, input.body, options);
}

/**
 * 解析 GET Bucket 的响应 XML：每个 Contents 里的 Key、IsTruncated 与 NextMarker。
 *
 * 请求不带 encoding-type，Key 是 XML 转义后的原文。文档说截断时一定返回 NextMarker（这一页最后一个 Key）；
 * 万一没有，用这一页最后一个 Key 当下一页的 marker，效果相同。截断了却一个 Key 都没有时视为解析失败，避免漏删。
 *
 * @throws Error 不是 ListBucketResult，或缺少 IsTruncated、翻页标记
 */
export function parseCosListResponse(xml: string): IObjectListPage {
  const { keys, isTruncated } = parseListBucketKeys(xml);
  if (!isTruncated) {
    return { keys, nextCursor: null };
  }
  const marker = pickXmlText(xml, 'NextMarker') ?? keys.at(-1) ?? null;
  if (marker === null) {
    throw new Error('IsTruncated 为 true 却没有 NextMarker');
  }
  return { keys, nextCursor: marker };
}

/**
 * 列出某个前缀下的一页文件：`GET /?prefix=…&max-keys=1000[&marker=…]`。
 *
 * @param marker 上一页的 NextMarker；第一页传 null
 * @throws StorageRequestError
 */
export async function listCosObjectsPage(
  config: IStorageBucketConfig,
  prefix: string,
  marker: string | null,
  options: IStorageRequestOptions = {},
): Promise<IObjectListPage> {
  const query: Array<readonly [string, string]> = [
    ['prefix', prefix],
    ['max-keys', String(STORAGE_MAX_KEYS_PER_REQUEST)],
  ];
  if (marker !== null) {
    query.push(['marker', marker]);
  }
  const xml = await sendCosRequest(config, 'list_objects', { method: 'GET', query, headers: {} }, undefined, options);
  try {
    return parseCosListResponse(xml);
  } catch (error) {
    throw new StorageRequestError('list_objects', `响应解析失败：${error instanceof Error ? error.message : 'UnknownError'}`);
  }
}

/**
 * 批量删除文件：`POST /?delete`，简单模式（成功时返回空的 DeleteResult），带 Content-MD5。删除不存在的文件不算错误。
 *
 * @param keys 1～1000 个对象路径
 * @throws StorageRequestError
 */
export async function deleteCosObjects(
  config: IStorageBucketConfig,
  keys: readonly string[],
  options: IStorageRequestOptions = {},
): Promise<void> {
  assertDeleteBatchSize(keys);
  const body = buildDeleteObjectsBody(keys);
  const text = await sendCosRequest(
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

/** 把一个 COS 桶包装成头像模块用的 IObjectStore */
export function createCosStore(config: IStorageBucketConfig): IObjectStore {
  return {
    putObject: (input, options) => putCosObject(config, input, options),
    presignGetUrl: (objectKey, date, expiresSeconds) => presignCosGetUrl(config, objectKey, date, expiresSeconds),
    listObjectsPage: (prefix, cursor, options) => listCosObjectsPage(config, prefix, cursor, options),
    deleteObjects: (keys, options) => deleteCosObjects(config, keys, options),
  };
}
