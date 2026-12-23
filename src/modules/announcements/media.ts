/**
 * 公告的视频和静态图：管理端传上来，存进和头像同一个桶的 `{环境}/announcements/{产品}/{uuid}.{扩展名}`，公开读。
 *
 * 每次都是新文件名，内容不会变。不依赖数据库与环境变量，可单独测试。
 */
import { randomUUID } from 'node:crypto';

import type { IAvatarStorageConfig } from '../../config/avatar-storage.js';
import type { ProductCode } from '../../config/products.js';
import { badRequest, errorName, mediaUploadFailed, payloadTooLarge } from '../../shared/errors.js';
import { isJpeg } from '../../shared/image.js';
import type { IObjectStore } from '../../shared/object-storage.js';
import type { AnnouncementContent } from './schemas.js';

/** 单个视频的上限；5 秒左右的动画一般不到 500 KB */
export const VIDEO_MAX_BYTES = 2 * 1024 * 1024;

/** 单张静态图的上限 */
export const IMAGE_MAX_BYTES = 500 * 1024;

/** 文件的缓存时间：文件名每次都新，内容不变，缓存久一点省流量 */
const MEDIA_CACHE_CONTROL = 'public, max-age=2592000';

/** 能传的文件类型 */
export const MEDIA_CONTENT_TYPES = ['video/mp4', 'image/png', 'image/jpeg'] as const;

/** 能传的文件类型 */
export type MediaContentType = (typeof MEDIA_CONTENT_TYPES)[number];

/** 每种文件的扩展名、大小上限，以及按文件头判断内容是不是真的是它 */
const MEDIA_RULES: Record<MediaContentType, { extension: string; maxBytes: number; matches: (bytes: Uint8Array) => boolean }> = {
  // MP4 第 5～8 个字节是 ftyp
  'video/mp4': { extension: 'mp4', maxBytes: VIDEO_MAX_BYTES, matches: (bytes) => hasBytes(bytes, 4, [0x66, 0x74, 0x79, 0x70]) },
  'image/png': { extension: 'png', maxBytes: IMAGE_MAX_BYTES, matches: (bytes) => hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47]) },
  'image/jpeg': { extension: 'jpg', maxBytes: IMAGE_MAX_BYTES, matches: isJpeg },
};

/** 从 offset 起的字节是不是 expected */
function hasBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return expected.every((value, index) => bytes[offset + index] === value);
}

/** 是不是能传的文件类型；Content-Type 里可能带参数，只看分号前面 */
export function parseMediaContentType(header: string | undefined): MediaContentType | null {
  const value = header?.split(';')[0]?.trim().toLowerCase();
  return MEDIA_CONTENT_TYPES.find((type) => type === value) ?? null;
}

/** 某个产品的公告文件夹的公开地址，以 `/` 结尾；发布时用它确认地址是自己传上来的文件 */
export function mediaBaseUrl(storage: Pick<IAvatarStorageConfig, 'env' | 'publicBaseUrl'>, product: ProductCode): string {
  return `${storage.publicBaseUrl}/${storage.env}/announcements/${product}/`;
}

/**
 * 存一个文件，返回公开地址。
 *
 * @throws 400 文件头和类型对不上；413 太大；502 MEDIA_UPLOAD_FAILED 没存成
 */
export async function uploadMedia(
  storage: IAvatarStorageConfig,
  store: Pick<IObjectStore, 'putObject'>,
  product: ProductCode,
  contentType: MediaContentType,
  body: Uint8Array,
): Promise<string> {
  const rule = MEDIA_RULES[contentType];
  if (body.length > rule.maxBytes) {
    throw payloadTooLarge(contentType === 'video/mp4' ? '视频不能超过 2 MB' : '图片不能超过 500 KB');
  }
  if (!rule.matches(body)) {
    throw badRequest('文件内容和类型对不上');
  }
  const fileName = `${randomUUID()}.${rule.extension}`;
  try {
    await store.putObject({
      objectKey: `${storage.env}/announcements/${product}/${fileName}`,
      body,
      contentType,
      cacheControl: MEDIA_CACHE_CONTROL,
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'announcement_media_failed', error: errorName(error) }));
    throw mediaUploadFailed();
  }
  return mediaBaseUrl(storage, product) + fileName;
}

/** 公告里的视频和图片是不是都在 baseUrl 这个文件夹下；没有视频时算对 */
export function isMediaOwned(media: AnnouncementContent['media'], baseUrl: string | null): boolean {
  const clips = Object.values(media ?? {}).flatMap((item) => (item === undefined ? [] : [item.light, item.dark]));
  return clips.every((clip) => clip === null || (baseUrl !== null && [clip.videoUrl, clip.imageUrl].every((url) => url.startsWith(baseUrl))));
}
