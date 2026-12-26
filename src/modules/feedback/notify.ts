/**
 * 有新反馈时提醒管理员：推到手机（Bark）。没配 BARK_DEVICE_KEY 时什么都不做。
 */
import { env } from '../../config/env.js';
import { PRODUCT_NAMES, type ProductCode } from '../../config/products.js';
import type { FeedbackMessageRow } from '../../db/schema.js';
import { pushBark } from '../../shared/bark.js';

/**
 * 这条用户消息要不要提醒：它前面不是同一单里的用户消息时才提醒。
 *
 * 即新开一单，或管理员回复后用户又说话时提醒一次；用户连着发几条只提醒第一条。
 *
 * @param current 刚存好的用户消息
 * @param previous 同一对话里紧挨着的上一条消息；第一次发时没有
 */
export function shouldNotifyFeedback(
  current: Pick<FeedbackMessageRow, 'ticketId'>,
  previous: Pick<FeedbackMessageRow, 'sender' | 'ticketId'> | undefined,
): boolean {
  return previous === undefined || previous.sender === 'admin' || previous.ticketId !== current.ticketId;
}

/** 推一条「有新反馈」到管理员手机；只写产品名，不带用户和正文。不抛错，调用方不用等 */
export async function notifyNewFeedback(product: ProductCode): Promise<void> {
  if (env.BARK_DEVICE_KEY === undefined) {
    return;
  }
  await pushBark(
    { deviceKey: env.BARK_DEVICE_KEY, server: env.BARK_SERVER },
    { title: `${PRODUCT_NAMES[product]}有新反馈`, body: '点开看看', url: env.FEEDBACK_NOTIFY_URL },
  );
}
