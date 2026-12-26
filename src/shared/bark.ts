/**
 * Bark 手机推送：给管理员自己的手机发一条提醒。失败只记日志，不抛错。
 *
 * 推送会经过 Bark 的服务器和苹果，所以内容里不能带用户 ID、昵称和用户写的正文，只写「哪个产品有新反馈」这类话。
 */
import { errorName } from './errors.js';

/** Bark 官方服务地址；自建服务时用 BARK_SERVER 覆盖 */
const DEFAULT_BARK_SERVER = 'https://api.day.app';

/** 推送请求的超时 */
const BARK_TIMEOUT_MS = 10_000;

/** 推送在 Bark 里归到的分组 */
const BARK_GROUP = '芽豆反馈';

/** Bark 推送配置 */
export interface IBarkConfig {
  /** Bark App 里推送地址的设备 Key；是密钥，不能写进日志 */
  deviceKey: string;
  /** Bark 服务地址；没配时用官方服务 */
  server?: string | undefined;
}

/** 一条推送的内容 */
export interface IBarkMessage {
  title: string;
  body: string;
  /** 点推送后打开的网址；没有时只打开 Bark */
  url?: string | undefined;
}

/**
 * 发一条 Bark 推送。设备 Key 放在请求体里而不是网址里，网址出现在报错中也不会泄露它。
 *
 * @returns 是否发送成功；失败已经记过日志
 */
export async function pushBark(config: IBarkConfig, message: IBarkMessage): Promise<boolean> {
  try {
    const response = await fetch(`${(config.server ?? DEFAULT_BARK_SERVER).replace(/\/+$/, '')}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        device_key: config.deviceKey,
        title: message.title,
        body: message.body,
        url: message.url,
        group: BARK_GROUP,
      }),
      signal: AbortSignal.timeout(BARK_TIMEOUT_MS),
    });
    // 用不到响应内容，读完好让连接放回去
    await response.arrayBuffer();
    if (!response.ok) {
      console.warn(`[bark] 推送失败：HTTP ${response.status}`);
    }
    return response.ok;
  } catch (error) {
    console.warn(`[bark] 推送失败：${errorName(error)}`);
    return false;
  }
}
