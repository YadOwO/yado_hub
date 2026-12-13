import { z } from '@hono/zod-openapi';

/** 「before 游标 + limit」分页的查询参数 */
export const PageQuerySchema = z.object({
  before: z.coerce.number().int().positive().optional().openapi({
    description: '上一页返回的 nextBefore，只返回比它旧的数据；不传表示从最新开始',
  }),
  limit: z.coerce.number().int().min(1).max(100).default(30).openapi({ description: '每页条数，默认 30，最多 100' }),
});

/** 下一页游标 */
export const NextBeforeSchema = z.number().int().nullable().openapi({ description: '下一页的 before；没有更多时为 null' });

/** 一页数据与下一页游标 */
export interface IPage<T> {
  items: T[];
  /** 下一页的 before 游标；没有更多时为 null */
  nextBefore: number | null;
}

/**
 * 把多查一条的结果切成一页：查询时 limit + 1，多出来的那条说明还有下一页。
 */
export function toPage<T>(rows: T[], limit: number, cursorOf: (row: T) => number): IPage<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items.at(-1);
  return { items, nextBefore: hasMore && last !== undefined ? cursorOf(last) : null };
}
