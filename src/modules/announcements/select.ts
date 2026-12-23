/**
 * 挑出该给一次请求看的公告：按版本、语言、类型的先后筛好排好。纯函数，不依赖数据库与环境变量。
 */
import type { AnnouncementType } from '../../db/schema.js';
import type { AnnouncementContent, AnnouncementDTO, AnnouncementLanguage } from './schemas.js';

/** 除新功能外最多给几条：App 一次打开只弹一条，给多了没用 */
const MAX_ITEMS = 5;

/** 同时有几条时谁先弹：数字小的先 */
const TYPE_ORDER: Record<AnnouncementType, number> = { notice: 0, gift: 1, greeting: 2, feature: 3 };

/** 参与挑选的一条公告；没停用、没到结束时间、发给了这个人，都已经在查询里筛过 */
export interface ICandidate extends AnnouncementContent {
  id: string;
  type: AnnouncementType;
  minVersion: string | null;
  createdAt: Date;
}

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
    minVersion: candidate.minVersion,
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
 * 新功能只留最新的一条：隔了几个版本才更新的人，不把每个版本的介绍都看一遍。
 */
export function selectAnnouncements(
  candidates: readonly ICandidate[],
  version: string,
  language: AnnouncementLanguage,
): AnnouncementDTO[] {
  const visible = candidates
    .filter((item) => item.minVersion === null || compareVersions(version, item.minVersion) >= 0)
    .toSorted((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || b.createdAt.getTime() - a.createdAt.getTime())
    .map((item) => toDTO(item, language))
    .filter((item) => item !== null);
  const feature = visible.find((item) => item.type === 'feature');
  const others = visible.filter((item) => item.type !== 'feature').slice(0, MAX_ITEMS);
  return feature === undefined ? others : [...others, feature];
}
