/**
 * 图片文件头校验：头像和公告的视频、图片共用，不依赖数据库与环境变量。
 */

/** JPEG 文件开头的三个字节（SOI 标记加下一个标记的 0xFF） */
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

/** 判断文件内容是不是 JPEG（只看开头的标记，图片能不能解码交给审核服务和 App） */
export function isJpeg(bytes: Uint8Array): boolean {
  return JPEG_MAGIC.every((byte, index) => bytes[index] === byte);
}
