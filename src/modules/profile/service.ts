/**
 * 个人资料（头像、昵称）：把 avatar.ts、name.ts 接上配置、Logto、阿里云内容审核与数据库。
 *
 * Logto 账户中心里头像、昵称对用户只读，App 只能经这里改：配了内容审核（广州服务器）时先审再写，没配（美国服务器）时直接写。
 */
import type { ProductCode } from '../../config/products.js';
import { env } from '../../config/env.js';
import { moderateAvatarImage, moderateNickname } from '../../shared/aliyun-green.js';
import { isUserDeleted } from '../../shared/deleted-users.js';
import { serviceNotConfigured } from '../../shared/errors.js';
import { createLogtoManagementClient } from '../../shared/logto-management.js';
import { changeAvatar, deleteUserAvatars } from './avatar.js';
import { recordModeration } from './moderation-records.js';
import { changeName } from './name.js';
import type { AvatarChangedDTO, NameChangedDTO } from './schemas.js';

/** 进程内复用的 Logto Management API 客户端，共享 M2M token 缓存；没配 M2M 凭证时为 null */
const logtoClient = env.logtoManagement === null ? null : createLogtoManagementClient(env.logtoManagement);

/** 每个用户正在进行的换头像，同一用户的下一次要等上一次做完 */
const avatarChangesInFlight = new Map<string, Promise<unknown>>();

/**
 * 按用户串行执行：同一用户的两次换头像并发时，后完成的那次删旧头像会删掉先完成那次刚存的文件。
 * 只在内存里排队，和限流计数一样基于单实例部署。
 */
async function runForUserInOrder<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = avatarChangesInFlight.get(userId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  avatarChangesInFlight.set(userId, current);
  try {
    return await current;
  } finally {
    if (avatarChangesInFlight.get(userId) === current) {
      avatarChangesInFlight.delete(userId);
    }
  }
}

/**
 * 换头像，见 avatar.ts 的 changeAvatar。
 *
 * @throws 403 ACCOUNT_DELETED：改资料与注销同时发生、注销先完成
 * @throws 503 SERVICE_NOT_CONFIGURED：没配头像存储或 Logto M2M 凭证
 */
export async function changeUserAvatar(product: ProductCode, userId: string, jpeg: Uint8Array): Promise<AvatarChangedDTO> {
  const storage = env.avatarStorage;
  const moderation = env.contentModeration;
  if (storage === null || logtoClient === null) {
    throw serviceNotConfigured('暂时还不能更换头像');
  }
  return runForUserInOrder(userId, () =>
    changeAvatar(
      {
        storage,
        logto: logtoClient,
        moderate: moderation === null ? null : (imageUrl, dataId) => moderateAvatarImage(moderation, imageUrl, dataId),
        recordModeration: (verdict) => recordModeration(userId, product, 'avatar', verdict),
        isUserDeleted: () => isUserDeleted(userId),
      },
      product,
      userId,
      jpeg,
    ),
  );
}

/**
 * 改昵称，见 name.ts 的 changeName。
 *
 * @throws 403 ACCOUNT_DELETED：改资料与注销同时发生、注销先完成
 * @throws 503 SERVICE_NOT_CONFIGURED：没配 Logto M2M 凭证
 */
export async function changeUserName(product: ProductCode, userId: string, name: string | null): Promise<NameChangedDTO> {
  const moderation = env.contentModeration;
  if (logtoClient === null) {
    throw serviceNotConfigured('暂时还不能修改昵称');
  }
  return changeName(
    {
      logto: logtoClient,
      moderate: moderation === null ? null : (content, dataId) => moderateNickname(moderation, content, dataId),
      recordModeration: (verdict) => recordModeration(userId, product, 'name', verdict),
    },
    product,
    userId,
    name,
  );
}

/**
 * 注销时删掉用户的全部头像文件，返回删除的文件数；没配头像存储时不可能有文件，返回 0。
 *
 * @throws 502 ACCOUNT_DELETION_FAILED（details.step 为 avatars）
 */
export function deleteUserAvatarFiles(userId: string): Promise<number> {
  return env.avatarStorage === null ? Promise.resolve(0) : deleteUserAvatars(env.avatarStorage, userId);
}

export { deleteUserModerationRecords } from './moderation-records.js';
