/**
 * 个人资料的用户端路由，挂在 /v1/profile 下：换头像、改昵称。
 *
 * 必须登录；只能改当前用户自己的资料。Logto 账户中心里头像、昵称对用户只读，App 只能经这里改，
 * 配了内容审核（广州服务器）时先审再写。路由由 createProfileRoutes 按传入的依赖组装，测试时可以换掉鉴权、限流与业务实现。
 */
import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { ProductCode } from '../../config/products.js';
import { requireAuth } from '../../middleware/auth.js';
import { avatarRateLimit, nameRateLimit } from '../../middleware/rate-limit.js';
import { payloadTooLarge } from '../../shared/errors.js';
import { createApp, jsonError } from '../../shared/openapi.js';
import type { AppEnv } from '../../types.js';
import { AVATAR_CONTENT_TYPE, AVATAR_MAX_BYTES } from './avatar.js';
import {
  AvatarBodySchema,
  AvatarChangedSchema,
  ChangeNameSchema,
  NameChangedSchema,
  ProfileProductParamsSchema,
  type AvatarChangedDTO,
  type NameChangedDTO,
} from './schemas.js';
import { changeUserAvatar, changeUserName } from './service.js';

/** 组装个人资料路由需要的依赖 */
export interface IProfileRouteDeps {
  /** 鉴权中间件，线上是 requireAuth，写入 userId */
  auth: MiddlewareHandler<AppEnv>;
  /** 换头像的限流，挂在鉴权之后 */
  avatarRateLimit: MiddlewareHandler<AppEnv>;
  /** 改昵称的限流，挂在鉴权之后 */
  nameRateLimit: MiddlewareHandler<AppEnv>;
  /** 换头像的实现 */
  changeAvatar: (product: ProductCode, userId: string, jpeg: Uint8Array) => Promise<AvatarChangedDTO>;
  /** 改昵称的实现 */
  changeName: (product: ProductCode, userId: string, name: string | null) => Promise<NameChangedDTO>;
}

/** 按依赖组装个人资料子应用 */
export function createProfileRoutes(deps: IProfileRouteDeps): OpenAPIHono<AppEnv> {
  const app = createApp();

  /** 换头像的 OpenAPI 契约 */
  const changeAvatarRoute = createRoute({
    method: 'put',
    path: '/{product}/avatar',
    tags: ['profile'],
    summary: '换头像',
    description:
      '请求体是 JPEG 原始字节（Content-Type: image/jpeg），1 B～1 MiB。hub 存进 OSS，配了内容审核时先审，' +
      '通过后写进 Logto 并删掉旧头像，返回新头像地址；App 不用再写 Logto。大陆服务器要等审核，可能要几秒。',
    middleware: [
      deps.auth,
      deps.avatarRateLimit,
      bodyLimit({
        maxSize: AVATAR_MAX_BYTES,
        onError: () => {
          throw payloadTooLarge('头像不能超过 1 MiB');
        },
      }),
    ] as const,
    security: [{ Bearer: [] }],
    request: {
      params: ProfileProductParamsSchema,
      body: { required: true, content: { [AVATAR_CONTENT_TYPE]: { schema: AvatarBodySchema } } },
    },
    responses: {
      200: { description: '新头像已生效', content: { 'application/json': { schema: AvatarChangedSchema } } },
      400: jsonError('产品代号不对、文件为空或不是 JPEG，或当前账号的用户 ID 不能用作头像路径'),
      401: jsonError('未通过身份校验'),
      403: jsonError('换头像与注销账号同时发生、注销先完成，code 为 ACCOUNT_DELETED'),
      413: jsonError('超过 1 MiB'),
      422: jsonError('没通过内容审核，details.field 为 avatar'),
      429: jsonError('操作过于频繁，details.rule 为 per_minute 或 per_day'),
      502: jsonError('CONTENT_MODERATION_UNAVAILABLE 审核服务暂时不可用，或 PROFILE_UPDATE_FAILED 存文件、写 Logto 失败'),
      503: jsonError('服务端没配头像存储或 Logto M2M 凭证'),
    },
  });

  app.openapi(changeAvatarRoute, async (c) => {
    const { product } = c.req.valid('param');
    const jpeg = new Uint8Array(await c.req.arrayBuffer());
    return c.json(await deps.changeAvatar(product, c.get('userId'), jpeg), 200);
  });

  /** 改昵称的 OpenAPI 契约 */
  const changeNameRoute = createRoute({
    method: 'put',
    path: '/{product}/name',
    tags: ['profile'],
    summary: '改昵称',
    description:
      '去掉首尾空白，空串或 null 表示清空。配了内容审核时非空昵称先审，通过后写进 Logto，返回写进去的昵称；App 不用再写 Logto。',
    middleware: [deps.auth, deps.nameRateLimit] as const,
    security: [{ Bearer: [] }],
    request: {
      params: ProfileProductParamsSchema,
      body: { required: true, content: { 'application/json': { schema: ChangeNameSchema } } },
    },
    responses: {
      200: { description: '新昵称已生效', content: { 'application/json': { schema: NameChangedSchema } } },
      400: jsonError('参数校验失败：超过 128 个字符或含控制字符'),
      401: jsonError('未通过身份校验'),
      403: jsonError('改昵称与注销账号同时发生、注销先完成，code 为 ACCOUNT_DELETED'),
      422: jsonError('没通过内容审核，details.field 为 name'),
      429: jsonError('操作过于频繁，details.rule 为 per_minute 或 per_day'),
      502: jsonError('CONTENT_MODERATION_UNAVAILABLE 审核服务暂时不可用，或 PROFILE_UPDATE_FAILED 写 Logto 失败'),
      503: jsonError('服务端没配 Logto M2M 凭证'),
    },
  });

  app.openapi(changeNameRoute, async (c) => {
    const { product } = c.req.valid('param');
    const { name } = c.req.valid('json');
    return c.json(await deps.changeName(product, c.get('userId'), name), 200);
  });

  return app;
}

/** 个人资料用户端子应用 */
export default createProfileRoutes({
  auth: requireAuth,
  avatarRateLimit,
  nameRateLimit,
  changeAvatar: changeUserAvatar,
  changeName: changeUserName,
});
