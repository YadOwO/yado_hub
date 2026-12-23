/**
 * 按配置打开对象存储：美国服务器是腾讯云 COS，广州服务器与 dev 是阿里云 OSS。头像、公告的视频和图片共用一个桶。
 */
import type { IAvatarStorageConfig } from '../config/avatar-storage.js';
import { createCosStore } from './cos.js';
import type { IObjectStore } from './object-storage.js';
import { createOssStore } from './oss.js';

/** 按配置里的服务商创建对象存储客户端 */
export function openObjectStore(storage: IAvatarStorageConfig): IObjectStore {
  return storage.provider === 'tencent-cos' ? createCosStore(storage) : createOssStore(storage);
}
