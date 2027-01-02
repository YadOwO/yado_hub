/** 代发公告命令行的纯逻辑：读草稿、算确认码、排版给人看的内容。不联网、不读凭证，可单独测试。 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** 语言代号和名字；没填繁体时用户看到简体，没填英文时英文用户看不到这条 */
const LANGUAGES = { 'zh-Hans': '简体', 'zh-Hant': '繁体', en: '英文' };

/** 类型的名字，也是弹窗顶上的小字 */
const TYPES = { feature: '新功能', notice: '通知', greeting: '祝福', gift: '礼物' };

/** 按扩展名认文件类型 */
const CONTENT_TYPES = { '.mp4': 'video/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

/** 草稿里能写的字段；写错名字时直接报错，免得漏发了礼物或结束时间还不知道 */
const FIELDS = ['id', 'product', 'type', 'minVersion', 'endsAt', 'texts', 'media', 'action', 'gift', 'trials'];

/** 一条公告里由发布的人决定的内容；ID、统计、是不是试发这些不算 */
const CONTENT_KEYS = ['product', 'type', 'texts', 'media', 'action', 'gift', 'minVersion', 'endsAt'];

/** 出错时给人看的一句话 */
export class AnnounceError extends Error {}

/**
 * 读草稿：补齐没写的字段。内容对不对由服务器校验，这里只拦会让人误会的写法。
 *
 * @returns 请求体里除 isTrial 以外的部分；media 里还是本地文件路径
 */
export function parseDraft(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new AnnounceError('草稿不是合法的 JSON');
  }
  const unknown = Object.keys(value).filter((key) => !FIELDS.includes(key));
  if (unknown.length > 0) {
    throw new AnnounceError(`草稿里有不认识的字段：${unknown.join('、')}`);
  }
  if (!(value.type in TYPES)) {
    throw new AnnounceError(`type 要是 ${Object.keys(TYPES).join('、')} 之一`);
  }
  const languages = Object.keys(value.texts ?? {});
  const wrong = [...languages, ...Object.keys(value.media ?? {})].filter((language) => !(language in LANGUAGES));
  if (wrong.length > 0) {
    throw new AnnounceError(`不认识的语言：${wrong.join('、')}`);
  }
  if (!languages.includes('zh-Hans')) {
    throw new AnnounceError('缺简体的标题');
  }
  if (typeof value.endsAt === 'string' && Number.isNaN(Date.parse(value.endsAt))) {
    throw new AnnounceError('endsAt 要写成 2027-01-04T00:00:00+08:00 这样，带时区');
  }
  if (typeof value.endsAt === 'string' && !/(Z|[+-]\d{2}:\d{2})$/.test(value.endsAt)) {
    throw new AnnounceError('endsAt 没写时区，结尾加上 +08:00 或 -08:00');
  }
  return {
    id: (value.id ?? randomUUID()).toLowerCase(),
    product: value.product ?? 'yadoa',
    type: value.type,
    minVersion: value.minVersion ?? null,
    endsAt: value.endsAt ? new Date(value.endsAt).toISOString() : null,
    texts: Object.fromEntries(Object.entries(value.texts).map(([key, text]) => [key, { title: text.title, body: text.body ?? null }])),
    media: value.media ?? null,
    action: value.action ?? null,
    gift: value.gift
      ? { points: 0, pointsValidDays: 30, membershipDays: 0, allowsNewAccounts: false, ...value.gift }
      : null,
  };
}

/** 把 media 里的每个本地文件换成 replace(路径) 的结果；没有视频时返回 null */
export async function mapMedia(media, replace) {
  if (media === null) {
    return null;
  }
  const clip = async (value) => ({ videoUrl: await replace(value.video), imageUrl: await replace(value.image) });
  const result = {};
  for (const [language, { light, dark }] of Object.entries(media)) {
    result[language] = { light: await clip(light), dark: dark ? await clip(dark) : null };
  }
  return result;
}

/** 读一个视频或图片；路径相对草稿所在的文件夹 */
export function readMediaFile(draftPath, file) {
  const contentType = CONTENT_TYPES[extname(file ?? '').toLowerCase()];
  if (contentType === undefined) {
    throw new AnnounceError(`只能传 MP4、PNG、JPEG，每段视频要配一张静态图：${file}`);
  }
  try {
    return { contentType, body: readFileSync(resolve(dirname(draftPath), file)) };
  } catch {
    throw new AnnounceError(`读不到文件：${file}`);
  }
}

/**
 * 确认码：内容、视频图片、发到哪几台都算进去。用户点头的是哪一份就只能发哪一份，改过一个字就对不上。
 */
export async function confirmCode(draft, draftPath, targets) {
  const media = await mapMedia(draft.media, (file) =>
    createHash('sha256').update(readMediaFile(draftPath, file).body).digest('hex'),
  );
  const content = JSON.stringify({ ...draft, media, targets: [...targets].sort() });
  return createHash('sha256').update(content).digest('hex').slice(0, 8);
}

/** 用户看到的内容算出来的码：试发后变了就要重新试发。结束时间、最低版本和发到哪不影响弹窗的样子，不算在内 */
export function contentCode(draft, draftPath) {
  return confirmCode({ ...draft, endsAt: null, minVersion: null }, draftPath, []);
}

/** 服务器返回的公告是不是要发的那份；同一 ID 重发时服务器返回旧的那条、也不报错，只能靠比内容发现 */
export function isSameAnnouncement(sent, expected) {
  return CONTENT_KEYS.every((key) => isDeepStrictEqual(sent[key], expected[key]));
}

/** 时刻同时写北京时间和美西时间，用户在美西、用户群多在大陆 */
export function formatTime(iso) {
  const format = (timeZone) =>
    new Intl.DateTimeFormat('zh-CN', { timeZone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(new Date(iso));
  return `${format('Asia/Shanghai')} 北京（${format('America/Los_Angeles')} 美西）`;
}

/** 礼物的一句话 */
function giftText(gift) {
  return [
    gift.points > 0 ? `${gift.points} 点（领取后 ${gift.pointsValidDays} 天内有效）` : '',
    gift.membershipDays > 0 ? `${gift.membershipDays} 天会员` : '',
  ].filter(Boolean).join(' + ');
}

/** 排版成给用户确认的样子；存草稿时 targetNames 为空，发给谁由用户在管理端选 */
export function describeDraft(draft, targetNames) {
  const lines = [`类型：${TYPES[draft.type]}`];
  for (const [language, name] of Object.entries(LANGUAGES)) {
    const text = draft.texts[language];
    if (text !== undefined) {
      lines.push(`${name}：${text.title}${text.body ? `\n      ${text.body.replaceAll('\n', '\n      ')}` : ''}`);
    } else {
      lines.push(language === 'en' ? '英文：没填，英文用户看不到这条' : `${name}：没填，显示简体`);
    }
  }
  lines.push(`视频：${draft.media === null ? '没有' : Object.keys(draft.media).map((key) => LANGUAGES[key]).join('、')}`);
  lines.push(`按钮：${draft.gift ? '领取' : draft.action === null ? '只有「知道了」' : draft.action.kind === 'page' ? `去看看 → App 的 ${draft.action.page} 页` : `查看详情 → ${draft.action.url}`}`);
  if (draft.gift !== null) {
    // 新账号能领时带上字段名，agent 照着抄回草稿文件时才知道写什么
    const audience = draft.gift.allowsNewAccounts ? '发布之后注册的新账号也能领（allowsNewAccounts: true）' : '只给发布之前注册的账号';
    lines.push(`礼物：${giftText(draft.gift)}；${audience}，发出去收不回来`);
  }
  lines.push(`最低版本：${draft.minVersion ?? '不限（1.8 起才能收到公告）'}`);
  lines.push(`结束：${draft.endsAt === null ? '不自动结束，直到停用' : formatTime(draft.endsAt)}`);
  lines.push(targetNames.length === 0 ? '发给谁、发到哪：在管理端选' : `发到：${targetNames.join('、')}，所有人`);
  return lines.join('\n');
}

/** 草稿里每段视频和静态图的地址，一段一行；各台服务器的地址不同，都要列出来 */
function describeMediaUrls(media) {
  const lines = [];
  for (const [server, byLanguage] of Object.entries(media ?? {})) {
    for (const [language, name] of Object.entries(LANGUAGES)) {
      for (const appearance of ['light', 'dark']) {
        const clip = byLanguage?.[language]?.[appearance];
        if (clip) {
          lines.push(`  ${server} ${name} ${appearance}：视频 ${clip.videoUrl}，静态图 ${clip.imageUrl}`);
        }
      }
    }
  }
  return lines;
}

/** 用户改过的草稿存不进去时给 agent 看的：服务器上现在的内容，和看过之后怎么再存 */
export function describeConflict(current) {
  const media = current.media?.us ?? current.media?.cn ?? null;
  const lines = [`现在的内容（${formatTime(current.updatedAt)}改）：`, describeDraft({ ...current, media }, [])];
  const mediaLines = describeMediaUrls(current.media);
  if (mediaLines.length > 0) {
    lines.push(...mediaLines, '用户可能换过视频：先把上面的视频和静态图下载到草稿文件旁边，media 里写下载后的本地路径，不然会被草稿文件里的旧视频盖掉');
  }
  lines.push(current.targets.length === 0
    ? '管理端现在没勾服务器'
    : `管理端现在勾的服务器：${current.targets.join('、')}（dev 的草稿显示成 us）；--to 照这个写，线上和 dev 不要混`);
  lines.push(`先把用户改的地方抄进草稿文件，再加 --seen ${current.updatedAt} 存一次`);
  return lines.join('\n');
}

/** 没点主按钮的人怎么关掉的。老版本 App 报的分不清；只有老版本的数时不写前两个 0，免得看成没人点「知道了」。旧版 hub 没有前两个数 */
function describeClosed({ acknowledge = 0, swipe = 0, dismiss }) {
  const known = `${acknowledge} 人点「知道了」、${swipe} 人划掉`;
  const unclear = `${dismiss} 人用老版本关掉（分不清哪种）`;
  if (dismiss === 0) return known;
  return acknowledge + swipe > 0 ? `${known}、${unclear}` : unclear;
}

/** 一条已发公告的状态和总数，一行 */
export function describeSent(item, now = new Date()) {
  const state = item.stoppedAt !== null ? '已停用' : item.endsAt !== null && new Date(item.endsAt) <= now ? '已结束' : '生效中';
  const { stats } = item;
  const claimed = item.gift === null ? '' : `，${stats.claimed} 人领到`;
  const audience = item.audience === 'all' ? '所有人' : `指定 ${item.recipientCount} 人`;
  return `${item.id}  [${state}] ${item.isTrial ? '试发 ' : ''}${TYPES[item.type]}「${item.texts['zh-Hans'].title}」 ${audience}，${formatTime(item.createdAt)}发；` +
    `${stats.shown} 人看到、${stats.primary} 人点按钮、${describeClosed(stats)}${claimed}；没登录的看到 ${stats.guestShown} 次`;
}
