/**
 * 把图片字节包成响应，用户端与管理端共用。
 */
import { IMAGE_CONTENT_TYPE } from './schemas.js';

/** JPEG 响应：截图里常有余额和流水，不许代理、浏览器和 App 的网络库把它存到磁盘上；App 和管理端自己在内存里留着 */
export function imageResponse(bytes: Uint8Array): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': IMAGE_CONTENT_TYPE,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
