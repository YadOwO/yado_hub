/**
 * 阿里云内容安全（增强版，API 版本 2022-03-02）的两个同步接口：审头像图片（ImageModeration，服务 profilePhotoCheck）、
 * 审昵称（TextModerationPlus，服务 nickname_detection_pro）。
 *
 * 不引入 SDK，按阿里云文档「RPC 风格 API 签名机制」（HMAC-SHA1，签名版本 1.0）自己发 POST 请求；
 * 本文件不 import config/env.ts，配置与 fetch 由调用方传入，方便单独测试。
 *
 * 判定：返回的 RiskLevel 为 none 或 low 算通过，high 或 medium 算不通过（没有人工复审，拿不准的一律不通过），
 * 其他没见过的取值也按不通过处理；接口出错、超时、响应不合预期抛 ContentModerationError，由调用方决定怎么回复用户。
 *
 * 安全：AccessKey Secret、签名、图片的临时下载地址、昵称原文、命中的风险词都不能进日志或错误信息；
 * 本文件抛出的 ContentModerationError 只带接口名、状态码、阿里云错误码或错误名。
 */
import { createHmac, randomUUID } from 'node:crypto';

import { ossUriEncode } from './oss.js';

/** 内容安全增强版的 API 版本 */
const GREEN_API_VERSION = '2022-03-02';

/** 审头像图片用的服务：针对头像场景，查色情、涉政、暴恐、违禁、广告引流、图中文字等 */
export const AVATAR_MODERATION_SERVICE = 'profilePhotoCheck';

/** 审昵称用的服务：用户昵称检测专业版 */
export const NICKNAME_MODERATION_SERVICE = 'nickname_detection_pro';

/** 单次审核请求的默认超时（毫秒）：阿里云服务端最长 10 秒，这里多留一点网络时间 */
export const GREEN_REQUEST_TIMEOUT_MS = 12_000;

/** 判定为通过的风险等级：none 没有风险，low 低风险（文档建议可以不处理） */
const ALLOWED_RISK_LEVELS: ReadonlySet<string> = new Set(['none', 'low']);

/** 结果里表示「没有风险」的标签，记录时不需要存 */
const NO_RISK_LABELS: ReadonlySet<string> = new Set(['nonLabel', 'nonLabel_lib']);

/** 调用内容安全需要的配置；含 AccessKey Secret，不可整体写入日志 */
export interface IGreenConfig {
  /** 接入地址的地域，例如 cn-shanghai；请求发到 green-cip.{地域}.aliyuncs.com */
  region: string;
  /** RAM 用户的 AccessKey ID */
  accessKeyId: string;
  /** RAM 用户的 AccessKey Secret，只用来签名 */
  accessKeySecret: string;
}

/** 发审核请求的可选项，测试时注入假 fetch、更短的超时与固定的时间和随机数 */
export interface IGreenRequestOptions {
  /** 发请求用的 fetch，默认是全局 fetch */
  fetch?: typeof fetch;
  /** 超时（毫秒），默认 GREEN_REQUEST_TIMEOUT_MS */
  timeoutMs?: number;
  /** 签名时间，默认当前时间 */
  now?: () => Date;
  /** 生成 SignatureNonce，默认随机 UUID */
  nonce?: () => string;
}

/** 一次审核的结论 */
export interface IModerationVerdict {
  /** 是否通过 */
  isAllowed: boolean;
  /** 阿里云给的风险等级：high、medium、low、none */
  riskLevel: string;
  /** 命中的风险标签（例如 pornographic_adultContent），不含 nonLabel；只是类别名，不含用户内容 */
  labels: string[];
  /** 阿里云的请求 ID，排查时对得上；取不到时为 null */
  requestId: string | null;
}

/** 审核接口的名字，写进日志与错误 */
export type GreenAction = 'ImageModeration' | 'TextModerationPlus';

/**
 * 审核请求失败：网络错误、超时、非 200、业务 Code 不是 200、响应解析不了。
 *
 * 只带接口名与一句可以写进日志的说明（状态码、阿里云错误码、错误名），不带响应正文、签名与密钥。
 */
export class ContentModerationError extends Error {
  /** 失败的接口 */
  readonly action: GreenAction;
  /** 可写进日志的失败说明，例如 `HTTP 400 SignatureDoesNotMatch`、`Code 408`、`TimeoutError` */
  readonly detail: string;

  /** 构造审核失败的异常；detail 必须不含正文、签名与密钥 */
  constructor(action: GreenAction, detail: string) {
    super(`内容审核 ${action} 失败：${detail}`);
    this.name = 'ContentModerationError';
    this.action = action;
    this.detail = detail;
  }
}

/** 签名用的 UTC 时间，形如 2026-12-14T08:00:00Z（不带毫秒） */
export function formatGreenTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * RPC 风格的签名（HMAC-SHA1）：参数按名排序，名与值分别按 RFC 3986 编码后用 `=`、`&` 连起来，
 * 待签名串 = 方法 + `&` + 编码后的 `/` + `&` + 编码后的规范查询串，密钥是 AccessKey Secret 加一个 `&`，结果做 Base64。
 *
 * @param params 除 Signature 以外的全部参数（公共参数与接口参数）
 */
export function signAliyunRpc(method: 'GET' | 'POST', params: Readonly<Record<string, string>>, accessKeySecret: string): string {
  const canonicalQuery = Object.keys(params)
    .sort()
    .map((name) => `${ossUriEncode(name, false)}=${ossUriEncode(params[name] ?? '', false)}`)
    .join('&');
  const stringToSign = `${method}&${ossUriEncode('/', false)}&${ossUriEncode(canonicalQuery, false)}`;
  return createHmac('sha1', `${accessKeySecret}&`).update(stringToSign, 'utf8').digest('base64');
}

/** 从捕获的异常中取出可安全写入日志的错误名，不带 message */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

/** 取 unknown 值上的一个字段；不是对象或没有这个字段时返回 undefined */
function field(value: unknown, name: string): unknown {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const result: unknown = Reflect.get(value, name);
  return result;
}

/** 只含安全字符的短字符串（错误码、请求 ID、标签），否则返回 null，避免把正文带进日志 */
function safeToken(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : null;
}

/** 业务 Code 可能是数字（成功时是 200）或字符串（签名错误等网关错误），统一转成字符串 */
function codeText(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return safeToken(value);
}

/**
 * 从审核接口的响应体里取出结论。两个接口的 Data 结构一致：RiskLevel 与 Result[].Label。
 *
 * @throws ContentModerationError 业务 Code 不是 200，或缺少 Data.RiskLevel
 */
export function parseModerationResponse(action: GreenAction, body: unknown): IModerationVerdict {
  const code = codeText(field(body, 'Code'));
  if (code !== '200') {
    throw new ContentModerationError(action, `Code ${code ?? '缺失'}`);
  }
  const data = field(body, 'Data');
  const riskLevel = field(data, 'RiskLevel');
  if (typeof riskLevel !== 'string' || riskLevel === '') {
    throw new ContentModerationError(action, '响应缺少 Data.RiskLevel');
  }
  const result = field(data, 'Result');
  const results: unknown[] = Array.isArray(result) ? result : [];
  const labels = results
    .map((item) => safeToken(field(item, 'Label')))
    .filter((label): label is string => label !== null && !NO_RISK_LABELS.has(label));
  return {
    isAllowed: ALLOWED_RISK_LEVELS.has(riskLevel),
    riskLevel: safeToken(riskLevel) ?? 'unknown',
    labels: [...new Set(labels)],
    requestId: safeToken(field(body, 'RequestId')),
  };
}

/**
 * 签名并调用一个审核接口，返回结论。
 *
 * 不跟随重定向；HTTP 非 200 时只取响应里的 Code（例如 SignatureDoesNotMatch、Forbidden.RAM）写进错误，不取 Message。
 *
 * @throws ContentModerationError
 */
async function callModeration(
  config: IGreenConfig,
  action: GreenAction,
  service: string,
  serviceParameters: Record<string, string>,
  options: IGreenRequestOptions,
): Promise<IModerationVerdict> {
  const fetchFn = options.fetch ?? fetch;
  const params: Record<string, string> = {
    AccessKeyId: config.accessKeyId,
    Action: action,
    Format: 'JSON',
    Service: service,
    ServiceParameters: JSON.stringify(serviceParameters),
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: options.nonce?.() ?? randomUUID(),
    SignatureVersion: '1.0',
    Timestamp: formatGreenTimestamp(options.now?.() ?? new Date()),
    Version: GREEN_API_VERSION,
  };
  params.Signature = signAliyunRpc('POST', params, config.accessKeySecret);
  const body = Object.entries(params)
    .map(([name, value]) => `${ossUriEncode(name, false)}=${ossUriEncode(value, false)}`)
    .join('&');

  let status: number;
  let parsed: unknown;
  try {
    const response = await fetchFn(`https://green-cip.${config.region}.aliyuncs.com/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? GREEN_REQUEST_TIMEOUT_MS),
    });
    status = response.status;
    const text = await response.text();
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  } catch (error) {
    throw new ContentModerationError(action, errorName(error));
  }
  if (status !== 200) {
    const code = codeText(field(parsed, 'Code'));
    throw new ContentModerationError(action, [`HTTP ${status}`, code].filter((part) => part !== null).join(' '));
  }
  return parseModerationResponse(action, parsed);
}

/**
 * 审一张头像图片。
 *
 * @param imageUrl 审核服务能在 3 秒内下载到的地址（这里是 OSS 的临时下载地址），不能写进日志
 * @param dataId 这张图的标识（字母、数字、`_`、`-`、`.`，最长 64），阿里云控制台里按它对得上
 * @throws ContentModerationError
 */
export function moderateAvatarImage(
  config: IGreenConfig,
  imageUrl: string,
  dataId: string,
  options: IGreenRequestOptions = {},
): Promise<IModerationVerdict> {
  return callModeration(config, 'ImageModeration', AVATAR_MODERATION_SERVICE, { imageUrl, dataId }, options);
}

/**
 * 审一个昵称。
 *
 * @param content 去掉首尾空白后的昵称，最长 600 字（Logto 的昵称上限 128，远低于此）；不能写进日志
 * @param dataId 这次审核的标识，规则同 moderateAvatarImage
 * @throws ContentModerationError
 */
export function moderateNickname(
  config: IGreenConfig,
  content: string,
  dataId: string,
  options: IGreenRequestOptions = {},
): Promise<IModerationVerdict> {
  return callModeration(config, 'TextModerationPlus', NICKNAME_MODERATION_SERVICE, { content, dataId }, options);
}
