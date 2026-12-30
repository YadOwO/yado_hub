/**
 * 皮肤（节日装饰）的接口契约，App 与 yado_console 共用。
 */
import { z } from '@hono/zod-openapi';

import { PRODUCT_CODES, type ProductCode } from '../../config/products.js';

/**
 * 各产品能选的皮肤。皮肤画在 App 里，加新的要先发 App 新版本，再在这里登记，同时改 yado_console `modules/skins/api.ts`。
 * 已经登记的代号不能改名、不能换意思：老版本 App 照代号认；App 不认识的代号会当作不显示。
 */
export const SKIN_IDS: Readonly<Record<ProductCode, readonly string[]>> = {
  yadoa: ['christmas', 'new-year-2027'],
  yadoi: [],
};

/** 日期，`YYYY-MM-DD` */
const LastDaySchema = z.iso.date().nullable().openapi({
  description: '显示到哪一天（含），按手机当地的公历日期算；null 表示一直显示到有人改',
  example: '2027-01-31',
});

/** 皮肤代号 */
const SkinIdSchema = z.string().min(1).max(40).nullable().openapi({
  description: '皮肤代号；null 表示什么都不显示。App 不认识的代号也当作不显示',
  example: 'new-year-2027',
});

/** 路径参数里的产品代号 */
export const SkinProductParamsSchema = z.object({
  product: z.enum(PRODUCT_CODES).openapi({ param: { name: 'product', in: 'path' }, description: '产品代号' }),
});

/** App 取到的当前皮肤 */
export const CurrentSkinSchema = z.object({ skin: SkinIdSchema, lastDay: LastDaySchema }).openapi('CurrentSkin');

/** 管理端设置皮肤的请求 */
export const SetSkinSchema = z.object({ skin: SkinIdSchema, lastDay: LastDaySchema }).openapi('SetSkin');

/** 管理端看到的设置 */
export const AdminSkinSchema = z
  .object({
    skin: SkinIdSchema,
    lastDay: LastDaySchema,
    options: z.array(z.string()).openapi({ description: '这个产品能选的皮肤代号' }),
    updatedAt: z.iso.datetime().nullable().openapi({ description: '最后改的时刻；从没设过为 null' }),
  })
  .openapi('AdminSkin');

/** App 取到的当前皮肤 */
export type CurrentSkin = z.infer<typeof CurrentSkinSchema>;

/** 管理端设置皮肤的请求 */
export type SetSkin = z.infer<typeof SetSkinSchema>;

/** 管理端看到的设置 */
export type AdminSkin = z.infer<typeof AdminSkinSchema>;
