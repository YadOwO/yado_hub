/**
 * 图片文件头校验：头像和公告的视频、图片共用，不依赖数据库与环境变量。
 */

/** JPEG 文件开头的三个字节（SOI 标记加下一个标记的 0xFF） */
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

/** 判断文件内容是不是 JPEG（只看开头的标记，图片能不能解码交给审核服务和 App） */
export function isJpeg(bytes: Uint8Array): boolean {
  return JPEG_MAGIC.every((byte, index) => bytes[index] === byte);
}

/** 图片的像素尺寸 */
export interface IImageSize {
  /** 像素宽 */
  width: number;
  /** 像素高 */
  height: number;
}

/** 从 offset 起按大端读两个字节；越界时返回 null */
function readUint16(bytes: Uint8Array, offset: number): number | null {
  const high = bytes[offset];
  const low = bytes[offset + 1];
  return high === undefined || low === undefined ? null : (high << 8) | low;
}

/** 是不是写着尺寸的帧头标记（SOF0～SOF15）；C4、C8、CC 落在同一段里，但不是帧头 */
function isFrameHeaderMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/**
 * 读出 JPEG 的像素尺寸：从文件头逐段跳到帧头。不是 JPEG、文件残缺或尺寸为 0 时返回 null。
 *
 * 不看方向信息，App 上传前已经把图片转正。
 */
export function readJpegSize(bytes: Uint8Array): IImageSize | null {
  if (!isJpeg(bytes)) {
    return null;
  }
  let offset = 2;
  while (bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      // 标记前允许有任意个填充的 0xFF
      offset += 1;
      continue;
    }
    // 走到图像数据（SOS）或文件尾（EOI）还没见到帧头，就是残缺的文件
    if (marker === undefined || marker === 0xda || marker === 0xd9) {
      return null;
    }
    if (isFrameHeaderMarker(marker)) {
      // 帧头：标记 2 字节、长度 2 字节、精度 1 字节，然后是高和宽
      const height = readUint16(bytes, offset + 5);
      const width = readUint16(bytes, offset + 7);
      return width === null || height === null || width === 0 || height === 0 ? null : { width, height };
    }
    const length = readUint16(bytes, offset + 2);
    if (length === null || length < 2) {
      return null;
    }
    offset += 2 + length;
  }
  return null;
}
