/**
 * 按用户限流中间件。
 *
 * 计数保存在进程内存中：当前只部署单实例，重启后计数清零是可接受的；
 * 将来扩成多实例时，需要改为基于 Redis 的共享计数。
 */
import { createMiddleware } from 'hono/factory';

import { env } from '../config/env.js';
import { tooManyRequests } from '../shared/errors.js';
import type { AppEnv } from '../types.js';

/** 一个固定窗口内的计数状态 */
interface IWindowCounter {
  /** 当前窗口的起始时刻（毫秒时间戳） */
  windowStart: number;
  /** 当前窗口内已发生的调用次数 */
  count: number;
}

/** 一条限流规则 */
interface IRateRule {
  /** 规则名，用于错误详情，便于客户端区分是分钟级还是每日额度用尽 */
  name: 'per_minute' | 'per_day';
  /** 窗口长度（毫秒） */
  windowMs: number;
  /** 窗口内允许的最大次数 */
  max: number;
}

/** 分钟级限流窗口的毫秒长度 */
const MINUTE_MS = 60_000;
/** 每日额度使用连续 24 小时的固定窗口，不按日历零点重置 */
const DAY_MS = 24 * 60 * MINUTE_MS;

/** 计数表规模超过该值时清理过期条目，防止长期运行后内存无限增长 */
const SWEEP_THRESHOLD = 10_000;

/** 发消息以外的操作命中限流时，429 响应里给用户的提示 */
const OPERATION_RATE_LIMIT_MESSAGE = '操作过于频繁，请稍后再试';

/**
 * 创建一个按用户限流的中间件。每个中间件有独立的计数表，互不占用额度。
 *
 * 分钟频率与每日额度同时生效，任一规则耗尽即拒绝。必须挂在 requireAuth 之后，依赖其写入的 userId。
 *
 * @param message 命中限流时返回给客户端的提示
 */
function createUserRateLimit(
  perMinute: number,
  perDay: number,
  message = '发送过于频繁，请稍后再试',
): ReturnType<typeof createMiddleware<AppEnv>> {
  /** 本中间件的限流规则 */
  const rules: readonly IRateRule[] = [
    { name: 'per_minute', windowMs: MINUTE_MS, max: perMinute },
    { name: 'per_day', windowMs: DAY_MS, max: perDay },
  ];
  /** 计数表，key 为 `${规则名}:${userId}` */
  const counters = new Map<string, IWindowCounter>();

  /** 清理所有已过期的窗口 */
  function sweepExpired(now: number): void {
    for (const [key, counter] of counters) {
      if (now - counter.windowStart >= DAY_MS) {
        counters.delete(key);
      }
    }
  }

  /**
   * 检查并占用一次额度；命中限流时返回命中的规则。
   *
   * 先检查所有规则都有余量再统一计数，避免分钟级额度用尽时仍消耗每日额度。
   */
  function consume(userId: string, now: number): IRateRule | null {
    if (counters.size > SWEEP_THRESHOLD) {
      sweepExpired(now);
    }

    /** 暂存已通过检查的窗口，全部规则通过后才统一扣减额度 */
    const active: IWindowCounter[] = [];
    for (const rule of rules) {
      const key = `${rule.name}:${userId}`;
      let counter = counters.get(key);
      if (counter === undefined || now - counter.windowStart >= rule.windowMs) {
        counter = { windowStart: now, count: 0 };
        counters.set(key, counter);
      }
      if (counter.count >= rule.max) {
        return rule;
      }
      active.push(counter);
    }

    for (const counter of active) {
      counter.count += 1;
    }
    return null;
  }

  return createMiddleware<AppEnv>(async (c, next) => {
    const exceeded = consume(c.get('userId'), Date.now());
    if (exceeded !== null) {
      throw tooManyRequests(message, { rule: exceeded.name });
    }
    await next();
  });
}

/** 限制用户发送反馈消息的频率 */
export const feedbackMessageRateLimit = createUserRateLimit(
  env.FEEDBACK_RATE_LIMIT_PER_MINUTE,
  env.FEEDBACK_RATE_LIMIT_PER_DAY,
);

/** 每个用户每分钟最多传几张反馈图片：一条最多 4 张，够连着发几条 */
const FEEDBACK_IMAGE_RATE_LIMIT_PER_MINUTE = 20;

/** 每个用户每天最多传几张反馈图片；图片存在数据库里，兜住一个人能写进来的量（60 MiB） */
const FEEDBACK_IMAGE_RATE_LIMIT_PER_DAY = 60;

/** 限制用户上传反馈图片的频率；和发消息各用一份额度 */
export const feedbackImageRateLimit = createUserRateLimit(
  FEEDBACK_IMAGE_RATE_LIMIT_PER_MINUTE,
  FEEDBACK_IMAGE_RATE_LIMIT_PER_DAY,
);

/** 注销前验证身份：每个用户每分钟最多尝试（含发验证码）的次数，防止暴力试密码、试验证码 */
const ACCOUNT_VERIFICATION_RATE_LIMIT_PER_MINUTE = 5;

/** 注销前验证身份：每个用户每天最多尝试（含发验证码）的次数；发验证码也会给用户的邮箱发邮件，不能无限发 */
const ACCOUNT_VERIFICATION_RATE_LIMIT_PER_DAY = 30;

/**
 * 限制注销前验证身份的频率：密码和验证码的尝试、发送验证码共用同一份额度。
 * 注销是低频操作，正常用户几次内就能完成，额度写死在这里，不开环境变量。
 */
export const accountVerificationRateLimit = createUserRateLimit(
  ACCOUNT_VERIFICATION_RATE_LIMIT_PER_MINUTE,
  ACCOUNT_VERIFICATION_RATE_LIMIT_PER_DAY,
);

/** 注销前数据汇总：每个用户每分钟最多调用的次数；只有注销确认页才会调，正常使用几次内就够 */
const ACCOUNT_SUMMARY_RATE_LIMIT_PER_MINUTE = 10;

/** 注销前数据汇总：每个用户每天最多调用的次数 */
const ACCOUNT_SUMMARY_RATE_LIMIT_PER_DAY = 200;

/**
 * 限制注销前数据汇总的频率。取汇总会并行转调各下游服务（最多 3 个，各 10 秒超时），
 * 不限流的话任何登录用户都能把 hub 当成打向下游的流量放大器，所以要限流。
 * 单独一份额度，不和验证身份共用：共用的话，打开确认页会占掉试密码的次数。
 */
export const accountSummaryRateLimit = createUserRateLimit(
  ACCOUNT_SUMMARY_RATE_LIMIT_PER_MINUTE,
  ACCOUNT_SUMMARY_RATE_LIMIT_PER_DAY,
);

/**
 * 数据联动接口每个用户每分钟最多调用的次数。
 * App 在账户页出现与下拉刷新时才取汇总（距上次成功不到 5 分钟不再取），正常使用远低于此；
 * 上限主要防脚本循环调用，因为取汇总会转调来源产品的后端。
 */
const DATA_LINK_RATE_LIMIT_PER_MINUTE = 60;

/** 数据联动接口每个用户每天最多调用的次数 */
const DATA_LINK_RATE_LIMIT_PER_DAY = 3000;

/** 限制用户调用数据联动接口（列出、授权、取消、取汇总共用一份额度）的频率 */
export const dataLinkRateLimit = createUserRateLimit(DATA_LINK_RATE_LIMIT_PER_MINUTE, DATA_LINK_RATE_LIMIT_PER_DAY);

/** 每个用户每分钟最多换几次头像 */
const AVATAR_RATE_LIMIT_PER_MINUTE = 5;

/** 每个用户每天最多换几次头像；每次都要存文件、调一次图片审核，兜住 OSS 写入量与审核费用 */
const AVATAR_RATE_LIMIT_PER_DAY = 30;

/** 限制用户换头像的频率；计数表与其他功能分开，互不占用额度 */
export const avatarRateLimit = createUserRateLimit(
  AVATAR_RATE_LIMIT_PER_MINUTE,
  AVATAR_RATE_LIMIT_PER_DAY,
  OPERATION_RATE_LIMIT_MESSAGE,
);

/** 每个用户每分钟最多改几次昵称 */
const NAME_RATE_LIMIT_PER_MINUTE = 10;

/** 每个用户每天最多改几次昵称；每次都要调一次文本审核 */
const NAME_RATE_LIMIT_PER_DAY = 50;

/** 限制用户改昵称的频率；和换头像各用一份额度 */
export const nameRateLimit = createUserRateLimit(NAME_RATE_LIMIT_PER_MINUTE, NAME_RATE_LIMIT_PER_DAY, OPERATION_RATE_LIMIT_MESSAGE);

/** 每个用户每分钟最多取公告、报公告事件的次数 */
const ANNOUNCEMENT_RATE_LIMIT_PER_MINUTE = 60;

/** 每个用户每天最多取公告、报公告事件的次数 */
const ANNOUNCEMENT_RATE_LIMIT_PER_DAY = 2000;

/** 限制登录用户取公告、报「看到了、点了什么」的频率；App 每次回到前台最多取一次，正常使用远低于此 */
export const announcementRateLimit = createUserRateLimit(
  ANNOUNCEMENT_RATE_LIMIT_PER_MINUTE,
  ANNOUNCEMENT_RATE_LIMIT_PER_DAY,
  OPERATION_RATE_LIMIT_MESSAGE,
);

/** 每个用户每分钟最多领几次公告礼物 */
const GIFT_CLAIM_RATE_LIMIT_PER_MINUTE = 10;

/** 每个用户每天最多领几次公告礼物 */
const GIFT_CLAIM_RATE_LIMIT_PER_DAY = 100;

/** 限制用户领公告礼物的频率；重复领不会重复入账，这里只防脚本循环调用点数服务 */
export const giftClaimRateLimit = createUserRateLimit(
  GIFT_CLAIM_RATE_LIMIT_PER_MINUTE,
  GIFT_CLAIM_RATE_LIMIT_PER_DAY,
  OPERATION_RATE_LIMIT_MESSAGE,
);
