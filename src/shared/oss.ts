/**
 * 阿里云 OSS 的 V4 签名（OSS4-HMAC-SHA256）与头像用到的几种请求：上传文件（PutObject）、给审核服务的临时下载地址
 * （URL 里带 V4 签名的 GetObject）、列举文件（ListObjectsV2）、批量删除（DeleteMultipleObjects）。
 *
 * 不引入 OSS SDK，按阿里云文档「在 Header 中包含 V4 签名」「在 URL 中包含 V4 签名」自己实现；
 * 签名与请求构造都是纯函数，本文件不 import config/env.ts，配置与 fetch 由调用方传入，方便单独测试。
 *
 * 安全：AccessKey Secret、签名、OSS 返回的错误正文（签名不对时里面有待签名串）都不能进日志或错误信息；
 * 本文件抛出的 OssRequestError 只带操作名、状态码、OSS 错误码或错误名。临时下载地址里带签名，也不能写进日志。
 */
import { createHash, createHmac } from 'node:crypto';

/** V4 签名算法标识，表单字段 x-oss-signature-version 与 Authorization 头都用它 */
export const OSS_SIGNATURE_VERSION = 'OSS4-HMAC-SHA256';

/** 请求体不参与签名时 x-oss-content-sha256 与规范请求最后一行的固定值，OSS 只支持这一种 */
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

/** 签名范围里的服务名，固定为 oss */
const OSS_SERVICE = 'oss';

/** 签名范围的结尾，固定值 */
const OSS_REQUEST_TYPE = 'aliyun_v4_request';

/** 单个 OSS 请求的默认超时（毫秒） */
export const OSS_REQUEST_TIMEOUT_MS = 10_000;

/** ListObjectsV2 每页最多返回的文件数，也是 DeleteMultipleObjects 一次最多能删的文件数 */
export const OSS_MAX_KEYS_PER_REQUEST = 1000;

/** 按前缀删除时最多翻多少页，防止 OSS 返回异常的翻页标记时死循环（1000 页即 100 万个文件，远超头像的量） */
const MAX_LIST_PAGES = 1000;

/** 访问一个桶需要的配置 */
export interface IOssConfig {
  /** 桶名，例如 yado-avatars */
  bucket: string;
  /** 地域，不带 oss- 前缀，例如 cn-guangzhou；签名范围与访问域名都用它 */
  region: string;
  /** RAM 用户的 AccessKey ID */
  accessKeyId: string;
  /** RAM 用户的 AccessKey Secret，只用来推导签名密钥，不能写进日志 */
  accessKeySecret: string;
}

/** 桶的外网访问域名（虚拟主机风格），例如 yado-avatars.oss-cn-guangzhou.aliyuncs.com */
export function ossBucketHost(bucket: string, region: string): string {
  return `${bucket}.oss-${region}.aliyuncs.com`;
}

/** 桶的外网访问地址，不带末尾的 `/` */
export function ossBucketUrl(config: Pick<IOssConfig, 'bucket' | 'region'>): string {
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

/**
 * 按 RFC 3986 编码：只保留字母、数字与 `-_.~`，其余按 UTF-8 转成 %XX（大写）。
 *
 * @param isPath 是否是对象路径；路径里的 `/` 保留不编码，查询参数里的 `/` 要编码
 */
export function ossUriEncode(value: string, isPath: boolean): string {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return isPath ? encoded.replace(/%2F/g, '/') : encoded;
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
  const encodedName = ossUriEncode(name, false);
  return { name: encodedName, text: value === '' ? encodedName : `${encodedName}=${ossUriEncode(value, false)}` };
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
export function signOssRequest(config: IOssConfig, input: IOssRequestInput): IOssSignedRequest {
  const dateTime = formatOssDateTime(input.date);
  const day = dateTime.slice(0, 8);
  const scope = ossCredentialScope(day, config.region);
  const headers: Record<string, string> = {
    ...input.headers,
    'x-oss-content-sha256': UNSIGNED_PAYLOAD,
    'x-oss-date': dateTime,
  };

  const encodedKey = input.objectKey === undefined ? '' : ossUriEncode(input.objectKey, true);
  const canonicalRequest = buildOssCanonicalRequest(input.method, `/${config.bucket}/${encodedKey}`, input.query, headers);
  const stringToSign = [
    OSS_SIGNATURE_VERSION,
    dateTime,
    scope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');
  const signature = signWithKey(deriveOssSigningKey(config.accessKeySecret, day, config.region), stringToSign);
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
export function presignOssRequest(config: IOssConfig, input: IOssPresignInput): string {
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
  const encodedKey = ossUriEncode(input.objectKey, true);
  const canonicalRequest = buildOssCanonicalRequest(input.method, `/${config.bucket}/${encodedKey}`, query, input.headers);
  const stringToSign = [
    OSS_SIGNATURE_VERSION,
    dateTime,
    scope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');
  const signature = signWithKey(deriveOssSigningKey(config.accessKeySecret, day, config.region), stringToSign);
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
export function presignOssGetUrl(config: IOssConfig, objectKey: string, date: Date, expiresSeconds: number): string {
  return presignOssRequest(config, { method: 'GET', objectKey, query: [], headers: {}, date, expiresSeconds });
}

// MARK: - 上传、列举与删除

/** 发 OSS 请求的可选项，测试时注入假 fetch、更短的超时与固定时间 */
export interface IOssRequestOptions {
  /** 发请求用的 fetch，默认是全局 fetch */
  fetch?: typeof fetch;
  /** 单个请求的超时（毫秒），默认 OSS_REQUEST_TIMEOUT_MS */
  timeoutMs?: number;
  /** 调用方的总时限；中止后正在发的请求立即失败，后面的请求也不再发 */
  signal?: AbortSignal;
  /** 签名时间，默认当前时间 */
  now?: () => Date;
}

/** OSS 请求的类别，写进日志与错误，标明是哪一种请求失败 */
export type OssOperation = 'put_object' | 'list_objects' | 'delete_objects';

/**
 * OSS 请求失败：网络错误、超时、非 2xx、响应解析不了。
 *
 * 只带操作名与一句可以写进日志的说明（状态码、OSS 错误码、错误名），不带响应正文、签名与密钥。
 */
export class OssRequestError extends Error {
  /** 失败的请求类别 */
  readonly operation: OssOperation;
  /** 可写进日志的失败说明，例如 `HTTP 403 AccessDenied`、`TimeoutError` */
  readonly detail: string;

  /** 构造请求失败的异常；detail 必须不含正文、签名与密钥 */
  constructor(operation: OssOperation, detail: string) {
    super(`OSS ${operation} 失败：${detail}`);
    this.name = 'OssRequestError';
    this.operation = operation;
    this.detail = detail;
  }
}

/** 从捕获的异常中取出可安全写入日志的错误名，不带 message */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

/** 从 OSS 的错误 XML 里取一个只含安全字符的短字段（Code、EC），取不到时返回 null；不取 Message 等可能带待签名串的字段 */
function pickErrorField(xml: string, element: string): string | null {
  const match = new RegExp(`<${element}>([A-Za-z0-9.-]{1,64})</${element}>`).exec(xml);
  return match?.[1] ?? null;
}

/** 失败说明：状态码加 OSS 错误码（Code）与诊断码（EC），例如 `HTTP 403 AccessDenied 0003-00000001` */
function describeHttpFailure(status: number, body: string): string {
  return [`HTTP ${status}`, pickErrorField(body, 'Code'), pickErrorField(body, 'EC')]
    .filter((part) => part !== null)
    .join(' ');
}

/**
 * 签名并发送一个 OSS 请求，返回 2xx 响应的正文。
 *
 * 不跟随重定向，签名与凭证不会被带到别的地址。单个请求超时与调用方的总时限取先到的那个。
 *
 * @throws OssRequestError
 */
async function sendOssRequest(
  config: IOssConfig,
  operation: OssOperation,
  input: Omit<IOssRequestInput, 'date'>,
  body: string | Uint8Array | undefined,
  options: IOssRequestOptions,
): Promise<string> {
  const fetchFn = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? OSS_REQUEST_TIMEOUT_MS);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
  const signed = signOssRequest(config, { ...input, date: options.now?.() ?? new Date() });

  let status: number;
  let text: string;
  try {
    const response = await fetchFn(signed.url, {
      method: input.method,
      headers: signed.headers,
      body,
      redirect: 'error',
      signal,
    });
    status = response.status;
    // 读完响应体再判断，连接才能复用；读失败按这次请求失败处理
    text = await response.text();
  } catch (error) {
    throw new OssRequestError(operation, errorName(error));
  }
  if (status < 200 || status > 299) {
    throw new OssRequestError(operation, describeHttpFailure(status, text));
  }
  return text;
}

/** 上传文件的参数 */
export interface IOssPutObjectInput {
  /** 对象路径，不以 `/` 开头 */
  objectKey: string;
  /** 文件内容 */
  body: Uint8Array;
  /** 文件的 Content-Type，例如 image/jpeg */
  contentType: string;
  /** 文件的 Cache-Control，CDN 与 App 按它缓存；不传则不设 */
  cacheControl?: string;
}

/**
 * 上传一个文件：`PUT /{对象路径}`，带 Content-MD5，并用 x-oss-forbid-overwrite 禁止覆盖已有的同名文件。
 *
 * @throws OssRequestError
 */
export async function putOssObject(
  config: IOssConfig,
  input: IOssPutObjectInput,
  options: IOssRequestOptions = {},
): Promise<void> {
  const headers: Record<string, string> = {
    'content-type': input.contentType,
    'content-md5': ossContentMd5(input.body),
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

/** ListObjectsV2 的一页结果 */
export interface IOssListPage {
  /** 这一页的对象路径 */
  keys: string[];
  /** 下一页的翻页标记；没有下一页时为 null */
  nextContinuationToken: string | null;
}

/** 还原 XML 文本里的实体（OSS 返回的 Key 会把 &、< 等转义） */
function decodeXmlText(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_entity, name: string) => {
    switch (name) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        return String.fromCodePoint(name.startsWith('#x') ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
    }
  });
}

/** 把 XML 文本里的特殊字符转义，放进批量删除的请求体 */
function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 解析 ListObjectsV2 的响应 XML：每个 Contents 里的 Key、IsTruncated 与 NextContinuationToken。
 *
 * 请求不带 encoding-type，Key 是 XML 转义后的原文。IsTruncated 为 true 却没有翻页标记时视为解析失败，避免漏删。
 *
 * @throws Error 不是 ListBucketResult，或缺少 IsTruncated、翻页标记
 */
export function parseListObjectsV2Response(xml: string): IOssListPage {
  if (!/<ListBucketResult[\s>]/.test(xml)) {
    throw new Error('不是 ListBucketResult');
  }
  const keys: string[] = [];
  for (const contents of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([\s\S]*?)<\/Key>/.exec(contents[1] ?? '')?.[1];
    if (key === undefined || key === '') {
      throw new Error('Contents 缺少 Key');
    }
    keys.push(decodeXmlText(key));
  }

  const truncated = /<IsTruncated>\s*(true|false)\s*<\/IsTruncated>/.exec(xml)?.[1];
  if (truncated === undefined) {
    throw new Error('缺少 IsTruncated');
  }
  if (truncated === 'false') {
    return { keys, nextContinuationToken: null };
  }
  const token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
  if (token === undefined || token.trim() === '') {
    throw new Error('IsTruncated 为 true 却没有 NextContinuationToken');
  }
  return { keys, nextContinuationToken: decodeXmlText(token.trim()) };
}

/**
 * 列出某个前缀下的一页文件：`GET /?list-type=2&prefix=…&max-keys=1000[&continuation-token=…]`。
 *
 * @param continuationToken 上一页的 NextContinuationToken；第一页传 null
 * @throws OssRequestError
 */
export async function listOssObjectsPage(
  config: IOssConfig,
  prefix: string,
  continuationToken: string | null,
  options: IOssRequestOptions = {},
): Promise<IOssListPage> {
  const query: Array<readonly [string, string]> = [
    ['list-type', '2'],
    ['prefix', prefix],
    ['max-keys', String(OSS_MAX_KEYS_PER_REQUEST)],
  ];
  if (continuationToken !== null) {
    query.push(['continuation-token', continuationToken]);
  }
  const xml = await sendOssRequest(config, 'list_objects', { method: 'GET', query, headers: {} }, undefined, options);
  try {
    return parseListObjectsV2Response(xml);
  } catch (error) {
    throw new OssRequestError('list_objects', `响应解析失败：${error instanceof Error ? error.message : 'UnknownError'}`);
  }
}

/**
 * 批量删除的请求体：简单模式（Quiet 为 true，成功时 OSS 不返回正文），Key 做 XML 转义。
 */
export function buildDeleteObjectsBody(keys: readonly string[]): string {
  const objects = keys.map((key) => `<Object><Key>${escapeXmlText(key)}</Key></Object>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${objects}</Delete>`;
}

/** Content-MD5：请求体 MD5 的 Base64；批量删除必须带，上传带上让 OSS 校验文件没传坏 */
export function ossContentMd5(body: string | Uint8Array): string {
  return typeof body === 'string'
    ? createHash('md5').update(body, 'utf8').digest('base64')
    : createHash('md5').update(body).digest('base64');
}

/**
 * 批量删除文件：`POST /?delete`，简单模式，带 Content-MD5。删除不存在的文件不算错误。
 *
 * 简单模式成功时没有正文；万一正文里出现 Error 元素，按失败处理，不当成删完了。
 *
 * @param keys 1～1000 个对象路径
 * @throws OssRequestError
 */
export async function deleteOssObjects(
  config: IOssConfig,
  keys: readonly string[],
  options: IOssRequestOptions = {},
): Promise<void> {
  if (keys.length === 0 || keys.length > OSS_MAX_KEYS_PER_REQUEST) {
    throw new Error(`一次只能删除 1～${OSS_MAX_KEYS_PER_REQUEST} 个文件`);
  }
  const body = buildDeleteObjectsBody(keys);
  const text = await sendOssRequest(
    config,
    'delete_objects',
    {
      method: 'POST',
      query: [['delete', '']],
      headers: { 'content-type': 'application/xml', 'content-md5': ossContentMd5(body) },
    },
    body,
    options,
  );
  if (/<Error>/.test(text)) {
    throw new OssRequestError('delete_objects', '部分文件删除失败');
  }
}

/**
 * 删除一个文件夹（前缀）下的全部文件：列一页、删一页，按 continuation-token 翻页，返回删除的文件数。
 * 已经没有文件时返回 0，可以重复调用。
 *
 * 只删列表里以这个前缀开头的路径；OSS 返回了前缀以外的路径时直接失败，不去删别人的文件。
 *
 * @param prefix 文件夹前缀，必须以 `/` 结尾，防止 `dev/yadoa/abc` 误删 `dev/yadoa/abcd/` 下的文件
 * @throws OssRequestError
 */
export async function deleteOssObjectsWithPrefix(
  config: IOssConfig,
  prefix: string,
  options: IOssRequestOptions = {},
): Promise<number> {
  if (prefix.length < 2 || !prefix.endsWith('/') || prefix.startsWith('/')) {
    throw new Error('前缀必须是非根的文件夹路径，以 / 结尾');
  }
  let deletedCount = 0;
  let continuationToken: string | null = null;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const result: IOssListPage = await listOssObjectsPage(config, prefix, continuationToken, options);
    if (result.keys.some((key) => !key.startsWith(prefix))) {
      throw new OssRequestError('list_objects', '返回了前缀以外的文件');
    }
    if (result.keys.length > 0) {
      await deleteOssObjects(config, result.keys, options);
      deletedCount += result.keys.length;
    }
    if (result.nextContinuationToken === null) {
      return deletedCount;
    }
    continuationToken = result.nextContinuationToken;
  }
  throw new OssRequestError('list_objects', `超过 ${MAX_LIST_PAGES} 页`);
}
