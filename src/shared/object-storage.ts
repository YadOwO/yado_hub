/**
 * 对象存储的公共部分：阿里云 OSS（oss.ts）与腾讯云 COS（cos.ts）共用的请求发送、错误、XML 处理与按前缀删除。
 *
 * 两家的 XML 接口几乎一样（上传、列举、批量删除的请求体与响应结构相同），只有签名方式、访问域名与列举的翻页参数不同；
 * 各家实现 IObjectStore，头像模块只认这个接口。本文件不 import config/env.ts，配置与 fetch 由调用方传入。
 *
 * 安全：AccessKey Secret、签名、错误正文（签名不对时里面有待签名串）都不能进日志或错误信息；
 * StorageRequestError 只带操作名、状态码、错误码或错误名。临时下载地址里带签名，也不能写进日志。
 */
import { createHash } from 'node:crypto';

/** 单个存储请求的默认超时（毫秒） */
export const STORAGE_REQUEST_TIMEOUT_MS = 10_000;

/** 列举每页最多返回的文件数，也是批量删除一次最多能删的文件数（两家都是 1000） */
export const STORAGE_MAX_KEYS_PER_REQUEST = 1000;

/** 按前缀删除时最多翻多少页，防止返回异常的翻页标记时死循环（1000 页即 100 万个文件，远超头像的量） */
const MAX_LIST_PAGES = 1000;

/** 访问一个桶需要的配置；两家字段含义相同（腾讯云叫 SecretId / SecretKey） */
export interface IStorageBucketConfig {
  /** 桶名；腾讯云的桶名带 APPID，例如 yado-avatars-1250000000 */
  bucket: string;
  /** 地域，例如阿里云的 cn-guangzhou（不带 oss- 前缀）、腾讯云的 na-siliconvalley */
  region: string;
  /** 子账号的 AccessKey ID（腾讯云 SecretId） */
  accessKeyId: string;
  /** 子账号的 AccessKey Secret（腾讯云 SecretKey），只用来签名，不能写进日志 */
  accessKeySecret: string;
}

/** 发存储请求的可选项，测试时注入假 fetch、更短的超时与固定时间 */
export interface IStorageRequestOptions {
  /** 发请求用的 fetch，默认是全局 fetch */
  fetch?: typeof fetch;
  /** 单个请求的超时（毫秒），默认 STORAGE_REQUEST_TIMEOUT_MS */
  timeoutMs?: number;
  /** 调用方的总时限；中止后正在发的请求立即失败，后面的请求也不再发 */
  signal?: AbortSignal;
  /** 签名时间，默认当前时间 */
  now?: () => Date;
}

/** 存储请求的类别，写进日志与错误，标明是哪一种请求失败 */
export type StorageOperation = 'put_object' | 'list_objects' | 'delete_objects';

/**
 * 存储请求失败：网络错误、超时、非 2xx、响应解析不了。
 *
 * 只带操作名与一句可以写进日志的说明（状态码、错误码、错误名），不带响应正文、签名与密钥。
 */
export class StorageRequestError extends Error {
  /** 失败的请求类别 */
  readonly operation: StorageOperation;
  /** 可写进日志的失败说明，例如 `HTTP 403 AccessDenied`、`TimeoutError` */
  readonly detail: string;

  /** 构造请求失败的异常；detail 必须不含正文、签名与密钥 */
  constructor(operation: StorageOperation, detail: string) {
    super(`对象存储 ${operation} 失败：${detail}`);
    this.name = 'StorageRequestError';
    this.operation = operation;
    this.detail = detail;
  }
}

/** 上传文件的参数 */
export interface IPutObjectInput {
  /** 对象路径，不以 `/` 开头 */
  objectKey: string;
  /** 文件内容 */
  body: Uint8Array;
  /** 文件的 Content-Type，例如 image/jpeg */
  contentType: string;
  /** 文件的 Cache-Control，CDN 与 App 按它缓存；不传则不设 */
  cacheControl?: string;
}

/** 列举的一页结果 */
export interface IObjectListPage {
  /** 这一页的对象路径 */
  keys: string[];
  /** 下一页的翻页标记（OSS 是 continuation-token，COS 是 marker）；没有下一页时为 null */
  nextCursor: string | null;
}

/** 一个桶上头像要用到的几种操作，OSS 与 COS 各实现一份 */
export interface IObjectStore {
  /**
   * 上传一个文件，带 Content-MD5，禁止覆盖已有的同名文件。
   *
   * @throws StorageRequestError
   */
  putObject(input: IPutObjectInput, options?: IStorageRequestOptions): Promise<void>;
  /** 生成 GetObject 的临时下载地址，给内容审核服务下载还没公开的文件；地址里带签名，不能写进日志 */
  presignGetUrl(objectKey: string, date: Date, expiresSeconds: number): string;
  /**
   * 列出某个前缀下的一页文件，每页最多 1000 个。
   *
   * @param cursor 上一页的 nextCursor；第一页传 null
   * @throws StorageRequestError
   */
  listObjectsPage(prefix: string, cursor: string | null, options?: IStorageRequestOptions): Promise<IObjectListPage>;
  /**
   * 批量删除 1～1000 个文件，删除不存在的文件不算错误。
   *
   * @throws StorageRequestError
   */
  deleteObjects(keys: readonly string[], options?: IStorageRequestOptions): Promise<void>;
}

/**
 * 按 RFC 3986 编码：只保留字母、数字与 `-_.~`，其余按 UTF-8 转成 %XX（大写）。
 *
 * @param isPath 是否是对象路径；路径里的 `/` 保留不编码，查询参数里的 `/` 要编码
 */
export function uriEncode(value: string, isPath: boolean): string {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return isPath ? encoded.replace(/%2F/g, '/') : encoded;
}

/** Content-MD5：请求体 MD5 的 Base64；批量删除必须带，上传带上让存储服务校验文件没传坏 */
export function contentMd5(body: string | Uint8Array): string {
  return typeof body === 'string'
    ? createHash('md5').update(body, 'utf8').digest('base64')
    : createHash('md5').update(body).digest('base64');
}

/** 还原 XML 文本里的实体（列举返回的 Key 会把 &、< 等转义） */
export function decodeXmlText(text: string): string {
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
 * 批量删除的请求体：简单模式（Quiet 为 true，成功的不返回），Key 做 XML 转义。OSS 与 COS 格式相同。
 */
export function buildDeleteObjectsBody(keys: readonly string[]): string {
  const objects = keys.map((key) => `<Object><Key>${escapeXmlText(key)}</Key></Object>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${objects}</Delete>`;
}

/**
 * 校验一次批量删除的文件数：1～1000 个。
 *
 * @throws Error 数量不对，属于调用方的程序错误
 */
export function assertDeleteBatchSize(keys: readonly string[]): void {
  if (keys.length === 0 || keys.length > STORAGE_MAX_KEYS_PER_REQUEST) {
    throw new Error(`一次只能删除 1～${STORAGE_MAX_KEYS_PER_REQUEST} 个文件`);
  }
}

/**
 * 从 ListBucketResult 里取出每个 Contents 的 Key（还原 XML 实体）与 IsTruncated；翻页标记由各家自己取。
 *
 * @throws Error 不是 ListBucketResult，或缺少 Key、IsTruncated
 */
export function parseListBucketKeys(xml: string): { keys: string[]; isTruncated: boolean } {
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
  return { keys, isTruncated: truncated === 'true' };
}

/** 取出 XML 里某个元素的文本（去掉首尾空白、还原实体）；没有或为空时返回 null */
export function pickXmlText(xml: string, element: string): string | null {
  const text = new RegExp(`<${element}>([\\s\\S]*?)</${element}>`).exec(xml)?.[1]?.trim();
  return text === undefined || text === '' ? null : decodeXmlText(text);
}

/** 从捕获的异常中取出可安全写入日志的错误名，不带 message */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

/** 从错误 XML 里取一个只含安全字符的短字段（Code、EC），取不到时返回 null；不取 Message 等可能带待签名串的字段 */
function pickErrorField(xml: string, element: string): string | null {
  const match = new RegExp(`<${element}>([A-Za-z0-9.-]{1,64})</${element}>`).exec(xml);
  return match?.[1] ?? null;
}

/** 失败说明：状态码加错误码（Code）与阿里云的诊断码（EC），例如 `HTTP 403 AccessDenied 0003-00000001` */
function describeHttpFailure(status: number, body: string): string {
  return [`HTTP ${status}`, pickErrorField(body, 'Code'), pickErrorField(body, 'EC')]
    .filter((part) => part !== null)
    .join(' ');
}

/** 签好名、可以直接发送的请求 */
export interface ISignedStorageRequest {
  /** 完整地址 */
  url: string;
  /** 全部请求头，含签名 */
  headers: Record<string, string>;
}

/**
 * 签名并发送一个存储请求，返回 2xx 响应的正文。
 *
 * 不跟随重定向，签名与凭证不会被带到别的地址。单个请求超时与调用方的总时限取先到的那个。
 *
 * @param sign 按签名时间生成请求；签名时间取 options.now，默认当前时间
 * @throws StorageRequestError
 */
export async function sendStorageRequest(
  operation: StorageOperation,
  method: string,
  sign: (date: Date) => ISignedStorageRequest,
  body: string | Uint8Array | undefined,
  options: IStorageRequestOptions,
): Promise<string> {
  const fetchFn = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? STORAGE_REQUEST_TIMEOUT_MS);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
  const signed = sign(options.now?.() ?? new Date());

  let status: number;
  let text: string;
  try {
    const response = await fetchFn(signed.url, {
      method,
      headers: signed.headers,
      body,
      redirect: 'error',
      signal,
    });
    status = response.status;
    // 读完响应体再判断，连接才能复用；读失败按这次请求失败处理
    text = await response.text();
  } catch (error) {
    throw new StorageRequestError(operation, errorName(error));
  }
  if (status < 200 || status > 299) {
    throw new StorageRequestError(operation, describeHttpFailure(status, text));
  }
  return text;
}

/**
 * 检查简单模式批量删除的响应：成功时只返回出错的文件，出现 Error 元素就按失败处理，不当成删完了。
 *
 * @throws StorageRequestError
 */
export function assertDeleteSucceeded(responseText: string): void {
  if (/<Error>/.test(responseText)) {
    throw new StorageRequestError('delete_objects', '部分文件删除失败');
  }
}

/**
 * 删除一个文件夹（前缀）下的全部文件：列一页、删一页，翻页直到列完，返回删除的文件数。
 * 已经没有文件时返回 0，可以重复调用。
 *
 * 只删列表里以这个前缀开头的路径；返回了前缀以外的路径时直接失败，不去删别人的文件。
 *
 * @param prefix 文件夹前缀，必须以 `/` 结尾，防止 `dev/yadoa/abc` 误删 `dev/yadoa/abcd/` 下的文件
 * @throws StorageRequestError
 */
export async function deleteObjectsWithPrefix(
  store: IObjectStore,
  prefix: string,
  options: IStorageRequestOptions = {},
): Promise<number> {
  if (prefix.length < 2 || !prefix.endsWith('/') || prefix.startsWith('/')) {
    throw new Error('前缀必须是非根的文件夹路径，以 / 结尾');
  }
  let deletedCount = 0;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const result: IObjectListPage = await store.listObjectsPage(prefix, cursor, options);
    if (result.keys.some((key) => !key.startsWith(prefix))) {
      throw new StorageRequestError('list_objects', '返回了前缀以外的文件');
    }
    if (result.keys.length > 0) {
      await store.deleteObjects(result.keys, options);
      deletedCount += result.keys.length;
    }
    if (result.nextCursor === null) {
      return deletedCount;
    }
    cursor = result.nextCursor;
  }
  throw new StorageRequestError('list_objects', `超过 ${MAX_LIST_PAGES} 页`);
}
