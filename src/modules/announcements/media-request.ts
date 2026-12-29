/** 传公告视频和图片的接口怎么收文件，管理端和 agent 代发共用。 */
import { z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { ProductCode } from '../../config/products.js';
import { badRequest, payloadTooLarge } from '../../shared/errors.js';
import { jsonError } from '../../shared/openapi.js';
import type { AppEnv } from '../../types.js';
import { MEDIA_CONTENT_TYPES, parseMediaContentType, VIDEO_MAX_BYTES } from './media.js';
import { storeAnnouncementMedia } from './service.js';

/** 接口说明 */
export const MEDIA_DESCRIPTION = `请求体是文件原始字节，Content-Type 为 ${MEDIA_CONTENT_TYPES.join('、')}；视频最大 2 MB，图片最大 500 KB。返回公开地址。`;

/** 超过最大的一种（视频）就不往下读 */
export const mediaBodyLimit = bodyLimit({
  maxSize: VIDEO_MAX_BYTES,
  onError: () => {
    throw payloadTooLarge('视频不能超过 2 MB');
  },
});

/** 除鉴权以外的响应 */
export const mediaResponses = {
  200: { description: '已存好', content: { 'application/json': { schema: z.object({ url: z.url() }).openapi('AnnouncementMedia') } } },
  400: jsonError('类型不支持，或文件内容和类型对不上'),
  413: jsonError('太大'),
  502: jsonError('没存成，可重试'),
  503: jsonError('没配对象存储'),
};

/** 读请求里的文件并存好 */
export async function storeRequestMedia(c: Context<AppEnv>, product: ProductCode): Promise<{ url: string }> {
  const contentType = parseMediaContentType(c.req.header('Content-Type'));
  if (contentType === null) {
    throw badRequest('只能传 MP4、PNG、JPEG');
  }
  return { url: await storeAnnouncementMedia(product, contentType, new Uint8Array(await c.req.arrayBuffer())) };
}
