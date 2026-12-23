/**
 * 带机器凭证调下游服务按用户的内部接口：注销删除、注销前汇总、数据联动取汇总、发公告礼物四处共用。
 *
 * 本文件不依赖数据库与环境变量（只做类型引用），方便单元测试间接引用。
 */
import type { IDownstreamService } from '../config/account-deletion.js';

/** 下游服务内部接口的路径前缀，后面接 URL 编码后的用户 ID */
export const INTERNAL_USERS_PATH = '/internal/v1/users/';

/** 调下游按用户内部接口的请求参数 */
export interface IInternalUserRequest {
  /** HTTP 方法：汇总用 GET，删除用 DELETE，发礼物用 POST */
  method: 'GET' | 'DELETE' | 'POST';
  /** 接在用户 ID 后面的路径，例如 '/summary'；删除接口传空字符串 */
  pathSuffix: string;
  /** JSON 请求体，只有 POST 才有 */
  body?: Record<string, string | number>;
  /** 发请求用的 fetch，由调用方决定（测试时注入假 fetch） */
  fetch: typeof fetch;
  /** 超时（毫秒），到时请求被中止 */
  timeoutMs: number;
}

/**
 * 调下游服务的内部接口：`{baseUrl}/internal/v1/users/{userId}{pathSuffix}`，带这个服务专用的 Bearer 凭证。
 *
 * 不跟随重定向，凭证不会被带到别的地址。只发请求，不读响应体，响应体由调用方按各自约定读完。
 */
export function requestInternalUserEndpoint(
  service: IDownstreamService,
  userId: string,
  request: IInternalUserRequest,
): Promise<Response> {
  const fetchFn = request.fetch;
  return fetchFn(`${service.baseUrl}${INTERNAL_USERS_PATH}${encodeURIComponent(userId)}${request.pathSuffix}`, {
    method: request.method,
    headers: {
      Authorization: `Bearer ${service.token}`,
      Accept: 'application/json',
      ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(request.timeoutMs),
  });
}
