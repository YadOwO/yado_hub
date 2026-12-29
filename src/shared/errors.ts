/**
 * 统一错误定义与错误响应。
 *
 * 响应结构遵循平台跨服务约定：{ code, message, details? }
 */
import type { z } from '@hono/zod-openapi';
import { DrizzleQueryError } from 'drizzle-orm';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

import type { ErrorSchema } from './openapi.js';

/** 业务错误码 */
export const ErrorCode = {
  BadRequest: 'BAD_REQUEST',
  Unauthorized: 'UNAUTHORIZED',
  /** 已登录但不是管理员 */
  Forbidden: 'FORBIDDEN',
  NotFound: 'NOT_FOUND',
  TooManyRequests: 'TOO_MANY_REQUESTS',
  /** 请求体超过接口允许的大小 */
  PayloadTooLarge: 'PAYLOAD_TOO_LARGE',
  /** 消息 ID 已被其他对话或另一发送方使用 */
  MessageIdConflict: 'MESSAGE_ID_CONFLICT',
  /** 只能把对话最新一条反馈单改回待处理 */
  TicketNotLatest: 'TICKET_NOT_LATEST',
  /** 账号已注销，不再接受该用户的反馈写入 */
  AccountDeleted: 'ACCOUNT_DELETED',
  /** 注销账号的某一步（下游服务删除数据或删除 Logto 用户）失败，可重试；details.step 标明是哪一步 */
  AccountDeletionFailed: 'ACCOUNT_DELETION_FAILED',
  /** 注销票据无效、已过期或不属于当前用户，App 应回到验证身份这一步重新验证 */
  AccountVerificationRequired: 'ACCOUNT_VERIFICATION_REQUIRED',
  /** 注销前验证身份没通过；details.reason 标明原因 */
  IdentityVerificationFailed: 'IDENTITY_VERIFICATION_FAILED',
  /** 注销前验证身份时调用 Logto 失败（网络错误、超时、返回了没预期的状态码），可稍后重试 */
  IdentityVerificationUnavailable: 'IDENTITY_VERIFICATION_UNAVAILABLE',
  /** 请求没带注销票据：旧版 App 不认识验证身份这一步，需要更新 App */
  AppUpgradeRequired: 'APP_UPGRADE_REQUIRED',
  /** 服务端缺少必要配置，功能暂不可用 */
  ServiceNotConfigured: 'SERVICE_NOT_CONFIGURED',
  /** 取联动汇总时用户还没授权（或已取消授权） */
  DataLinkNotGranted: 'DATA_LINK_NOT_GRANTED',
  /** 联动来源没有打开（DATA_LINK_SOURCES 里没有它），授权与取汇总都不可用 */
  DataLinkUnavailable: 'DATA_LINK_UNAVAILABLE',
  /** 向来源产品后端取汇总数失败：请求出错、超时或响应不合契约 */
  DataLinkUpstreamFailed: 'DATA_LINK_UPSTREAM_FAILED',
  /** hub 还没取到过任何一张汇率表（刚部署、数据源和镜像都取不到） */
  ExchangeRatesUnavailable: 'EXCHANGE_RATES_UNAVAILABLE',
  /** 头像或昵称没通过内容审核；details.field 是 avatar 或 name */
  ContentRejected: 'CONTENT_REJECTED',
  /** 调内容审核服务失败（网络错误、超时、返回出错），可稍后重试 */
  ContentModerationUnavailable: 'CONTENT_MODERATION_UNAVAILABLE',
  /** 保存头像或昵称时存文件或写 Logto 失败，可稍后重试 */
  ProfileUpdateFailed: 'PROFILE_UPDATE_FAILED',
  /** 管理端查询 Logto 用户资料失败（网络错误、超时、返回出错），可稍后重试 */
  AdminUsersUnavailable: 'ADMIN_USERS_UNAVAILABLE',
  /** 公告已结束、已停用，或没有发给这个用户 */
  AnnouncementUnavailable: 'ANNOUNCEMENT_UNAVAILABLE',
  /** 同一产品、同一最低版本已经有一条生效中的新功能公告 */
  AnnouncementFeatureExists: 'ANNOUNCEMENT_FEATURE_EXISTS',
  /** 正式发布前没有试发过，或试发后内容又改了 */
  AnnouncementTrialRequired: 'ANNOUNCEMENT_TRIAL_REQUIRED',
  /** 草稿已经发布，或用户改过、agent 不能再改 */
  AnnouncementDraftConflict: 'ANNOUNCEMENT_DRAFT_CONFLICT',
  /** 发礼物时调点数服务失败，可重试，不会重复入账 */
  GiftClaimFailed: 'GIFT_CLAIM_FAILED',
  /** 公告的视频、图片没存进对象存储，可重试 */
  MediaUploadFailed: 'MEDIA_UPLOAD_FAILED',
  /** 反馈消息里引用的图片不存在、已被清理或不是本人传的，App 应重新上传后再发 */
  FeedbackImageMissing: 'FEEDBACK_IMAGE_MISSING',
  /** 反馈图片的 ID 已被别人或别的产品使用 */
  FeedbackImageIdConflict: 'FEEDBACK_IMAGE_ID_CONFLICT',
  Internal: 'INTERNAL_ERROR',
} as const;

/** 对外错误码的取值集合，防止构造异常时使用未约定的编码 */
export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

/** 可安全返回给客户端的错误状态码 */
export type AppErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 426 | 429 | 500 | 502 | 503;

/**
 * 业务异常。抛出后由全局 onError 统一转换为标准错误响应。
 */
export class AppError extends Error {
  /** 返回客户端的 HTTP 状态码，与业务错误码配套使用 */
  readonly status: AppErrorStatus;
  /** 供客户端稳定识别错误类型的业务编码 */
  readonly code: ErrorCodeValue;
  /** 可直接返回客户端的补充信息，调用方必须保证不含隐私或密钥 */
  readonly details?: unknown;

  /** 构造可直接转换为标准响应的业务异常；message 与 details 均须适合对外展示 */
  constructor(status: AppErrorStatus, code: ErrorCodeValue, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** 请求参数或业务约束不满足时返回 400，可附带安全的校验详情 */
export const badRequest = (message: string, details?: unknown): AppError =>
  new AppError(400, ErrorCode.BadRequest, message, details);

/** 身份凭证缺失或校验失败时返回 401 */
export const unauthorized = (message = '未通过身份校验'): AppError =>
  new AppError(401, ErrorCode.Unauthorized, message);

/** 已登录但没有管理员权限时返回 403 */
export const forbidden = (message = '没有权限'): AppError => new AppError(403, ErrorCode.Forbidden, message);

/** 领礼物时公告已结束、已停用，或没有发给这个用户，返回 409；App 提示「已经结束了」 */
export const announcementUnavailable = (): AppError =>
  new AppError(409, ErrorCode.AnnouncementUnavailable, '这份礼物已经结束了');

/** 发布新功能公告时同一最低版本已有一条生效中的，返回 409；details.id 是那一条 */
export const announcementFeatureExists = (id: string): AppError =>
  new AppError(409, ErrorCode.AnnouncementFeatureExists, '这个版本已经有一条生效中的新功能，要先停用它', { id });

/** 正式发布前没有试发过，或试发后内容又改了，返回 409 */
export const announcementTrialRequired = (message: string): AppError =>
  new AppError(409, ErrorCode.AnnouncementTrialRequired, message);

/** 存草稿时不能覆盖：已经发布了，或用户改过、agent 不能再改，返回 409 */
export const announcementDraftConflict = (message: string): AppError =>
  new AppError(409, ErrorCode.AnnouncementDraftConflict, message);

/** 发礼物时点数服务没成功，返回 502；重试不会重复入账 */
export const giftClaimFailed = (): AppError => new AppError(502, ErrorCode.GiftClaimFailed, '没领到，请再试一次');

/** 公告的视频、图片没存成，返回 502 */
export const mediaUploadFailed = (): AppError => new AppError(502, ErrorCode.MediaUploadFailed, '文件没传上去，请再试一次');

/** 访问的对话、反馈单不存在时返回 404 */
export const notFound = (message: string): AppError => new AppError(404, ErrorCode.NotFound, message);

/** 请求体超过接口允许的大小时返回 413 */
export const payloadTooLarge = (message = '请求体过大'): AppError =>
  new AppError(413, ErrorCode.PayloadTooLarge, message);

/** 用户调用频率耗尽时返回 429，详情可标识命中的限流规则 */
export const tooManyRequests = (message: string, details?: unknown): AppError =>
  new AppError(429, ErrorCode.TooManyRequests, message, details);

/** 消息 ID 已被其他对话或另一发送方使用时返回 409；客户端应换一个新 ID 重发 */
export const messageIdConflict = (): AppError =>
  new AppError(409, ErrorCode.MessageIdConflict, '消息 ID 已被使用');

/** 发反馈时带的图片找不到（没传成、传了超过一天被清理、不是本人的）返回 409；App 重新上传后再发 */
export const feedbackImageMissing = (): AppError =>
  new AppError(409, ErrorCode.FeedbackImageMissing, '图片需要重新上传');

/** 反馈图片的 ID 已被别人使用时返回 409；客户端应换一个新 ID */
export const feedbackImageIdConflict = (): AppError =>
  new AppError(409, ErrorCode.FeedbackImageIdConflict, '图片 ID 已被使用');

/** 把旧反馈单改回待处理时返回 409 */
export const ticketNotLatest = (): AppError =>
  new AppError(409, ErrorCode.TicketNotLatest, '只能把最新一条反馈单改回待处理');

/**
 * 已通过鉴权的发消息、数据联动授权、换头像、改昵称请求在处理中发现用户已进注销名单时返回 403（注销与它们同时发生）；
 * 注销之后的新请求在鉴权时就返回 401，到不了这里。
 */
export const accountDeleted = (): AppError => new AppError(403, ErrorCode.AccountDeleted, '账号已注销');

/**
 * 注销账号的某一步失败时返回 502，App 应提示用户重试；已完成的步骤可以重复执行。
 *
 * @param step 失败的那一步：下游服务名（如 yado-ai）或 logto；不含地址、凭证等内部细节
 */
export const accountDeletionFailed = (step: string): AppError =>
  new AppError(502, ErrorCode.AccountDeletionFailed, '注销没有完成，请稍后重试', { step });

/**
 * 注销票据无效、已过期或不属于当前用户时返回 403；App 应回到验证身份这一步，重新换一张票据。
 * 完全没带票据的请求不走这里，见 appUpgradeRequired。
 */
export const accountVerificationRequired = (): AppError =>
  new AppError(403, ErrorCode.AccountVerificationRequired, '请先验证身份');

/** 注销前验证身份没通过的原因，作为 details.reason 返回，App 据此给出对应提示 */
export type IdentityVerificationFailedReason =
  /** 密码不对 */
  | 'wrong_password'
  /** 验证码不对，可以再输一次 */
  | 'code_mismatch'
  /** 验证码已过期、已用完尝试次数或不存在，需要重新发送 */
  | 'code_invalid'
  /** Logto 账号没有可收验证码的主邮箱，换密码或重新登录验证 */
  | 'email_unavailable'
  /** 重新登录的 ID token 无效，或登录时间不在最近 5 分钟内 */
  | 'login_not_recent';

/**
 * 注销前验证身份没通过时返回 400。
 *
 * @param reason 失败原因；details 里只放这个枚举，不含密码、验证码、邮箱和 token
 */
export const identityVerificationFailed = (reason: IdentityVerificationFailedReason): AppError =>
  new AppError(400, ErrorCode.IdentityVerificationFailed, '身份验证没有通过', { reason });

/** 注销前验证身份时调用 Logto 失败时返回 502，App 提示稍后重试；不说明具体是哪一次调用失败 */
export const identityVerificationUnavailable = (): AppError =>
  new AppError(502, ErrorCode.IdentityVerificationUnavailable, '暂时无法验证身份，请稍后重试');

/** 注销请求没带注销票据时返回 426：旧版 App 没有验证身份这一步，提示用户更新 App */
export const appUpgradeRequired = (): AppError =>
  new AppError(426, ErrorCode.AppUpgradeRequired, '请更新 App 后再注销');

/**
 * 功能所需的配置缺失时返回 503：注销缺 Logto M2M 凭证或下游服务列表，改头像缺头像存储，改资料缺 Logto M2M 凭证。
 *
 * @param message 对外的提示，默认是注销的说法
 */
export const serviceNotConfigured = (message = '注销服务尚未配置'): AppError =>
  new AppError(503, ErrorCode.ServiceNotConfigured, message);

/** 取联动汇总时用户没有授权返回 403；App 应引导用户先授权 */
export const dataLinkNotGranted = (): AppError =>
  new AppError(403, ErrorCode.DataLinkNotGranted, '尚未授权数据联动');

/** 联动来源没有打开返回 404；此时授权与取汇总都不可用，取消授权不受影响 */
export const dataLinkUnavailable = (): AppError =>
  new AppError(404, ErrorCode.DataLinkUnavailable, '数据联动暂不可用');

/** 向来源产品后端取汇总数失败（请求出错、超时或响应不合契约）时返回 502；message 不带内部地址 */
export const dataLinkUpstreamFailed = (): AppError =>
  new AppError(502, ErrorCode.DataLinkUpstreamFailed, '获取联动数据失败，请稍后重试');

/** hub 一张汇率表都还没取到时返回 503；App 继续用本机缓存的汇率，稍后再取 */
export const exchangeRatesUnavailable = (): AppError =>
  new AppError(503, ErrorCode.ExchangeRatesUnavailable, '汇率暂不可用，请稍后重试');

/** 头像或昵称审核没通过时的字段 */
export type ContentRejectedField = 'avatar' | 'name';

/**
 * 头像或昵称没通过内容审核时返回 422，App 提示换一张图或换个名字；不说明命中了什么。
 *
 * @param field 没通过的是头像还是昵称
 */
export const contentRejected = (field: ContentRejectedField): AppError =>
  new AppError(
    422,
    ErrorCode.ContentRejected,
    field === 'avatar' ? '这张图片不能用作头像，换一张试试' : '这个名字不能用，换一个试试',
    { field },
  );

/** 调内容审核服务失败时返回 502，App 提示稍后重试；不说明是哪一步失败 */
export const contentModerationUnavailable = (): AppError =>
  new AppError(502, ErrorCode.ContentModerationUnavailable, '暂时无法审核，请稍后重试');

/** 保存头像或昵称时存文件或写 Logto 失败返回 502，App 提示稍后重试 */
export const profileUpdateFailed = (): AppError =>
  new AppError(502, ErrorCode.ProfileUpdateFailed, '保存没有成功，请稍后重试');

/** 管理端调用 Logto 查询用户资料失败时返回 502，不暴露上游细节 */
export const adminUsersUnavailable = (): AppError =>
  new AppError(502, ErrorCode.AdminUsersUnavailable, '暂时无法查询用户资料，请稍后重试');

/** 从捕获的异常中取出可安全写入日志的错误名，不带 message（message 里可能有地址等内部细节） */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

/** 全局错误处理输出的标准 JSON 结构，直接从对外契约 ErrorSchema 推导，契约改了这里跟着变 */
type ErrorBody = z.infer<typeof ErrorSchema>;

/**
 * 记录数据库查询失败，只写 SQL 文本（值都是 $1 这样的占位符）、错误名和错误码。
 *
 * 不能记录异常本身、它的 message / stack / params，以及底层错误的 message / detail / stack：
 * 里面带着查询参数或行数据，也就是用户提交的反馈正文和整张图片。
 */
function logDatabaseError(err: DrizzleQueryError, c: Context): void {
  const cause: unknown = err.cause;
  /** Postgres 的 SQLSTATE 或连接错误码（如 ECONNREFUSED），用来判断失败原因 */
  const code = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : null;
  console.error(
    JSON.stringify({
      event: 'database_query_failed',
      method: c.req.method,
      path: c.req.path,
      query: err.query,
      error: errorName(cause),
      code,
    }),
  );
}

/**
 * 全局错误处理。
 *
 * 未预期的异常只向客户端返回通用信息，详细堆栈仅记录在服务端日志，
 * 避免泄露内部实现细节。数据库错误写日志时不带查询参数，因为参数里是用户提交的内容。
 */
export function handleError(err: Error, c: Context): Response {
  if (err instanceof AppError) {
    const body: ErrorBody = { code: err.code, message: err.message };
    if (err.details !== undefined) {
      body.details = err.details;
    }
    return c.json(body, err.status);
  }

  if (err instanceof HTTPException) {
    const body: ErrorBody = { code: ErrorCode.BadRequest, message: err.message };
    return c.json(body, err.status);
  }

  if (err instanceof DrizzleQueryError) {
    logDatabaseError(err, c);
  } else {
    console.error('未处理的异常：', err);
  }
  const body: ErrorBody = { code: ErrorCode.Internal, message: '服务内部错误' };
  return c.json(body, 500);
}
