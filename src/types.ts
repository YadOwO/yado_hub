/**
 * Hono 应用的类型环境定义。
 */
import type { Env } from 'hono';

/** 约束中间件与业务路由共享的请求级上下文 */
export interface AppEnv extends Env {
  Variables: {
    /** 当前请求的用户标识，由鉴权中间件从 JWT 的 sub 写入 */
    userId: string;
    /** 用机器凭证的接口里当前请求的机器（agent）名字，由 middleware/machine.ts 写入；只在 /v1/agents、/v1/announcement-publisher 下有值 */
    machineId: string;
  };
}
