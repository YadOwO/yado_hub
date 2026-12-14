/**
 * 阿里云地域 ID 的格式校验，头像 OSS 与内容审核的配置共用。
 */

/** 地域 ID：形如 cn-guangzhou、us-west-1，小写字母数字用 `-` 连接；不能带 oss- 前缀 */
const ALIYUN_REGION_PATTERN = /^(?!oss-)[a-z0-9]+(?:-[a-z0-9]+)+$/;

/** 判断字符串是不是合法的阿里云地域 ID（不带 oss- 前缀） */
export function isAliyunRegionId(value: string): boolean {
  return ALIYUN_REGION_PATTERN.test(value);
}
