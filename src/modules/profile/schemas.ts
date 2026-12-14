/**
 * 个人资料接口的 Zod 契约。字段名是与 iOS 约定好的，不要改名。
 */
import { z } from '@hono/zod-openapi';

import { PRODUCT_CODES } from '../../config/products.js';
import { NAME_MAX_LENGTH } from './name.js';

/** 用户端路径参数：产品代号 */
export const ProfileProductParamsSchema = z.object({
  product: z
    .enum(PRODUCT_CODES)
    .openapi({ param: { name: 'product', in: 'path' }, description: '产品代号', example: 'yadoa' }),
});

/** 换头像的请求体：JPEG 原始字节，只用于生成文档，hub 自己读字节并校验 */
export const AvatarBodySchema = z.string().openapi({ type: 'string', format: 'binary', description: 'JPEG 图片，1 B～1 MiB' });

/** 换头像成功的响应 */
export const AvatarChangedSchema = z
  .object({
    avatarUrl: z.string().openapi({
      description: '新头像的公开地址，hub 已写进 Logto',
      example: 'https://avatar.yado1225.top/prod/yadoa/abc123/5f0e9c1a-0c7b-4f7e-9d3a-2b1c4e5f6a7b.jpg',
    }),
  })
  .openapi('AvatarChanged');

/** 不允许出现在昵称里的控制字符（换行、制表符等） */
const CONTROL_CHARACTERS = /\p{Cc}/u;

/** 改昵称的请求体：去掉首尾空白后最长 128 个字符，不能有控制字符；null 或空串表示清空 */
export const ChangeNameSchema = z
  .object({
    name: z
      .string()
      .trim()
      .max(NAME_MAX_LENGTH)
      .refine((value) => !CONTROL_CHARACTERS.test(value), { message: '昵称不能包含控制字符' })
      .nullable()
      .openapi({ description: '新昵称；null 或空串表示清空', example: '小芽' }),
  })
  .openapi('ChangeName');

/** 改昵称成功的响应 */
export const NameChangedSchema = z
  .object({
    name: z.string().nullable().openapi({ description: '写进 Logto 的昵称（已去掉首尾空白）；null 表示已清空', example: '小芽' }),
  })
  .openapi('NameChanged');

/** 换头像成功的响应 */
export type AvatarChangedDTO = z.infer<typeof AvatarChangedSchema>;

/** 改昵称成功的响应 */
export type NameChangedDTO = z.infer<typeof NameChangedSchema>;
