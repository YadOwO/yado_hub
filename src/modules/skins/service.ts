/**
 * 皮肤的读写：每个产品一行，改了就盖掉上一次的。
 */
import { eq } from 'drizzle-orm';

import type { ProductCode } from '../../config/products.js';
import { db } from '../../db/index.js';
import { appSkins } from '../../db/schema.js';
import { badRequest } from '../../shared/errors.js';
import { SKIN_IDS, type AdminSkin, type CurrentSkin, type SetSkin } from './schemas.js';

/** 什么都不显示 */
const NO_SKIN: CurrentSkin = { skin: null, lastDay: null };

/** 全世界最晚过完一天的时区比 UTC 晚 12 小时，一天要到第二天 UTC 12 点才在所有地方都过完 */
const LAST_TIMEZONE_DELAY_MS = 36 * 60 * 60 * 1000;

/** 这一天是不是在全世界都过完了；在这之前各地的手机自己按当地日期判断 */
export function isDayOverEverywhere(day: string, now: Date): boolean {
  return now.getTime() >= Date.parse(`${day}T00:00:00Z`) + LAST_TIMEZONE_DELAY_MS;
}

/** App 该显示什么：没设过、设成不显示、到期了都返回空 */
export function currentSkinOf(row: CurrentSkin | undefined, now: Date): CurrentSkin {
  if (row === undefined || row.skin === null) {
    return NO_SKIN;
  }
  if (row.lastDay !== null && isDayOverEverywhere(row.lastDay, now)) {
    return NO_SKIN;
  }
  return { skin: row.skin, lastDay: row.lastDay };
}

/** 检查并整理管理端填的内容：代号要登记过，日期不能已经过完；不显示时不留日期 */
export function normalizeSkin(product: ProductCode, input: SetSkin, now: Date): CurrentSkin {
  if (input.skin === null) {
    return NO_SKIN;
  }
  if (!SKIN_IDS[product].includes(input.skin)) {
    throw badRequest('没有这个皮肤');
  }
  if (input.lastDay !== null && isDayOverEverywhere(input.lastDay, now)) {
    throw badRequest('结束日期已经过了');
  }
  return { skin: input.skin, lastDay: input.lastDay };
}

/** 读一个产品的设置 */
async function readRow(product: ProductCode): Promise<typeof appSkins.$inferSelect | undefined> {
  const [row] = await db.select().from(appSkins).where(eq(appSkins.product, product));
  return row;
}

/** 给 App：现在显示哪个皮肤 */
export async function readCurrentSkin(product: ProductCode): Promise<CurrentSkin> {
  return currentSkinOf(await readRow(product), new Date());
}

/** 给管理端：现在的设置；到期的也照原样返回，让人看得见 */
export async function readAdminSkin(product: ProductCode): Promise<AdminSkin> {
  const row = await readRow(product);
  return {
    skin: row?.skin ?? null,
    lastDay: row?.lastDay ?? null,
    options: [...SKIN_IDS[product]],
    updatedAt: row?.updatedAt.toISOString() ?? null,
  };
}

/** 给管理端：换皮肤，马上生效 */
export async function setSkin(product: ProductCode, input: SetSkin, adminUserId: string): Promise<AdminSkin> {
  const now = new Date();
  const values = { ...normalizeSkin(product, input, now), updatedBy: adminUserId, updatedAt: now };
  await db.insert(appSkins).values({ product, ...values }).onConflictDoUpdate({ target: appSkins.product, set: values });
  return readAdminSkin(product);
}
