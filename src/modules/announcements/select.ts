/**
 * 挑出该给一次请求看的公告：按版本、语言、类型的先后筛好排好。纯函数，不依赖数据库与环境变量。
 */
import type { AnnouncementType } from '../../db/schema.js';
import type { AnnouncementContent, AnnouncementDTO, AnnouncementLanguage } from './schemas.js';

/** 同时有几条时谁先弹：数字小的先 */
const TYPE_ORDER: Record<AnnouncementType, number> = { notice: 0, gift: 1, greeting: 2, feature: 3 };

/** 参与挑选的一条公告；没停用、没到结束时间、发给了这个人，都已经在查询里筛过 */
export interface ICandidate extends AnnouncementContent {
  id: string;
  type: AnnouncementType;
  minVersion: string | null;
  /** 是不是试发 */
  isTrial: boolean;
  createdAt: Date;
}

/**
 * 试发的新功能给 App 的最低版本，比任何真实版本都大。
 *
 * App 只把新功能弹给第一次用的版本早于最低版本的人；照实给的话，试发账号在新装过的手机上看不到。
 */
const TRIAL_MIN_VERSION = '9999';

/** 按数字逐段比较版本号，缺的段按 0 算：1.10 大于 1.9，1.8 等于 1.8.0 */
export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

/**
 * 取一种语言的内容：没填繁体用简体；没填英文返回 null，不给英文用户看中文。
 */
function pickLanguage<T>(values: Partial<Record<AnnouncementLanguage, T>>, language: AnnouncementLanguage): T | null {
  return values[language] ?? (language === 'zh-Hant' ? values['zh-Hans'] : undefined) ?? null;
}

/** 转成给 App 的一条；没有这种语言的文字时返回 null */
function toDTO(candidate: ICandidate, language: AnnouncementLanguage): AnnouncementDTO | null {
  const text = pickLanguage(candidate.texts, language);
  if (text === null) {
    return null;
  }
  const { gift } = candidate;
  return {
    id: candidate.id,
    type: candidate.type,
    minVersion: candidate.isTrial && candidate.type === 'feature' ? TRIAL_MIN_VERSION : candidate.minVersion,
    title: text.title,
    body: text.body === '' ? null : text.body,
    media: candidate.media === null ? null : pickLanguage(candidate.media, language),
    action: candidate.action,
    gift:
      gift === null
        ? null
        : { points: gift.points, pointsValidDays: gift.pointsValidDays, membershipDays: gift.membershipDays },
  };
}

/**
 * 筛出当前版本、语言能看的公告，按「通知、礼物、祝福、新功能」排好，同类里新的在前。
 *
 * 试发的排在最前，也不看最低版本：点了试发，打开 App 就该看到它。
 * 新功能只留最新的一条（试发的另算）：隔了几个版本才更新的人，不把每个版本的介绍都看一遍。
 * 其他类型全部返回，不限条数：看过哪些只有 App 知道，它取第一条没看过的来弹，截断会让排在后面的永远弹不出来。
 */
export function selectAnnouncements(
  candidates: readonly ICandidate[],
  version: string,
  language: AnnouncementLanguage,
): AnnouncementDTO[] {
  const visible = candidates
    .filter((item) => item.isTrial || item.minVersion === null || compareVersions(version, item.minVersion) >= 0)
    .toSorted(
      (a, b) =>
        Number(b.isTrial) - Number(a.isTrial) ||
        TYPE_ORDER[a.type] - TYPE_ORDER[b.type] ||
        b.createdAt.getTime() - a.createdAt.getTime(),
    );
  const newestFeature = visible.find((item) => item.type === 'feature' && !item.isTrial && pickLanguage(item.texts, language) !== null);
  return visible
    .filter((item) => item.type !== 'feature' || item.isTrial || item === newestFeature)
    .map((item) => toDTO(item, language))
    .filter((item) => item !== null);
}
