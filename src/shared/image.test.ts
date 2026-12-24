import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readJpegSize } from './image.js';

/** 拼一个只有文件头的 JPEG：SOI、一段 APP0、帧头 */
function jpegHeader(width: number, height: number, frameMarker = 0xc0): Uint8Array {
  return Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46,
    0xff, frameMarker, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00,
  ]);
}

describe('readJpegSize', () => {
  it('读出基线和渐进式 JPEG 的宽高', () => {
    assert.deepEqual(readJpegSize(jpegHeader(1080, 2346)), { width: 1080, height: 2346 });
    assert.deepEqual(readJpegSize(jpegHeader(300, 200, 0xc2)), { width: 300, height: 200 });
  });

  it('标记前有填充的 0xFF 也能读', () => {
    const header = jpegHeader(10, 20);
    assert.deepEqual(readJpegSize(Uint8Array.from([...header.slice(0, 8), 0xff, ...header.slice(8)])), { width: 10, height: 20 });
  });

  it('空文件、不是 JPEG、残缺、尺寸为 0 都返回 null', () => {
    assert.equal(readJpegSize(new Uint8Array()), null);
    assert.equal(readJpegSize(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), null);
    assert.equal(readJpegSize(jpegHeader(1080, 2346).slice(0, 14)), null);
    assert.equal(readJpegSize(jpegHeader(0, 2346)), null);
    // 还没见到帧头就到了图像数据
    assert.equal(readJpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02])), null);
  });

  it('段长度写成 0 时不会死循环', () => {
    assert.equal(readJpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xe0])), null);
  });
});
