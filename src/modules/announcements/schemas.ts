/** 公告的请求与响应契约，用户端与管理端共用；发布时存进库里的 texts、media、action、gift 也用这里的结构读出来校验。 */
import { z } from '@hono/zod-openapi';

import { PRODUCT_CODES } from '../../config/products.js';
import { ANNOUNCEMENT_ACTIONS, ANNOUNCEMENT_AUDIENCES, ANNOUNCEMENT_TYPES } from '../../db/schema.js';

/** App 的界面语言 */
export const ANNOUNCEMENT_LANGUAGES = ['zh-Hans', 'zh-Hant', 'en'] as const;

/** App 的界面语言 */
export type AnnouncementLanguage = (typeof ANNOUNCEMENT_LANGUAGES)[number];

/** 能发礼物的产品：点数和会员目前只有芽豆账本有 */
export const GIFT_PRODUCTS: readonly string[] = ['yadoa'];

/** 一条公告最多点名发给多少人 */
export const MAX_RECIPIENTS = 1000;

/** 一次试发最多发给几个账号：试发是给自己人看的，不能拿它绕过「先试发」 */
export const MAX_TRIAL_RECIPIENTS = 5;

/** 一份礼物最多送多少点，和 yado_ai 的上限一致 */
export const GIFT_MAX_POINTS = 2000;

/** 一份礼物最多送多少天会员，点数最长也有效这么多天；和 yado_ai 的上限一致 */
export const GIFT_MAX_DAYS = 366;

/** App 版本号：一到三段数字，例如 1.8、1.8.1 */
const VersionSchema = z.string().regex(/^\d{1,4}(\.\d{1,4}){0,2}$/, '版本号形如 1.8 或 1.8.1');

/** 一种语言的标题和正文 */
const TextSchema = z.object({
  title: z.string().trim().min(1).max(60).openapi({ description: '标题', example: '预算，就是一条墨线' }),
  body: z.string().trim().max(300).nullable().openapi({ description: '正文；没有时为 null' }),
});

/** 一种外观的视频和静态图；视频放不了时显示静态图 */
const ClipSchema = z.object({
  videoUrl: z.url().openapi({ description: '无声循环播放的短视频，MP4' }),
  imageUrl: z.url().openapi({ description: '静态图，和视频同尺寸' }),
});

/** 一种语言的视频，深色没有时用浅色 */
const MediaSchema = z.object({ light: ClipSchema, dark: ClipSchema.nullable() });

/** 主按钮去哪 */
const ActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('page'),
    page: z.string().regex(/^[a-zA-Z]{1,40}$/).openapi({ description: 'App 内页面的代号；App 不认识时不显示这个按钮', example: 'budget' }),
  }),
  z.object({
    kind: z.literal('web'),
    url: z.url({ protocol: /^https$/ }).max(500).openapi({ description: '网页地址，只收 https' }),
  }),
]);

/** 礼物 */
const GiftSchema = z.object({
  points: z.number().int().min(0).max(GIFT_MAX_POINTS).openapi({ description: '送的点数，不送为 0' }),
  pointsValidDays: z.number().int().min(1).max(GIFT_MAX_DAYS).openapi({ description: '点数从领取时起有效几天' }),
  membershipDays: z.number().int().min(0).max(GIFT_MAX_DAYS).openapi({ description: '送的会员天数，不送为 0；只有会员功能，不带每月点数' }),
  allowsNewAccounts: z.boolean().openapi({ description: '发布之后才注册的账号能不能领；不能时没登录的人也看不到这条' }),
});

/** 各语言的文字：简体必填，其他可以不填 */
export const TextsSchema = z.object({ 'zh-Hans': TextSchema, 'zh-Hant': TextSchema.optional(), en: TextSchema.optional() });

/** 各语言的视频，都可以不填 */
export const MediaByLanguageSchema = z.object({
  'zh-Hans': MediaSchema.optional(),
  'zh-Hant': MediaSchema.optional(),
  en: MediaSchema.optional(),
});

/** 库里存的内容，读出来时整体校验一次 */
export const AnnouncementContentSchema = z.object({
  texts: TextsSchema,
  media: MediaByLanguageSchema.nullable(),
  action: ActionSchema.nullable(),
  gift: GiftSchema.nullable(),
});

/** 公告的内容 */
export type AnnouncementContent = z.infer<typeof AnnouncementContentSchema>;

/** agent 代发的礼物最多送多少点：万一发错或凭证泄露，损失有限；要送更多由管理员在管理端发 */
export const PUBLISHER_GIFT_MAX_POINTS = 100;

/** agent 代发的礼物最多送多少天会员 */
export const PUBLISHER_GIFT_MAX_DAYS = 31;

/** agent 代发、发给所有人的礼物最长能领多少天 */
export const PUBLISHER_GIFT_MAX_OPEN_DAYS = 31;

/** 发布公告时两种请求（管理员、agent 代发）共有的部分 */
const PublishFieldsSchema = AnnouncementContentSchema.extend({
  id: z.uuid().openapi({ description: '管理端生成；两台服务器发同一条时用同一个 ID，重发返回原来那条' }),
  product: z.enum(PRODUCT_CODES),
  type: z.enum(ANNOUNCEMENT_TYPES).openapi({ description: 'feature 新功能，notice 通知，greeting 祝福，gift 礼物' }),
  minVersion: VersionSchema.nullable().openapi({ description: '最低 App 版本；null 表示所有版本，新功能必填' }),
  endsAt: z.iso.datetime().nullable().openapi({ description: '结束时刻；null 表示直到停用。试发时不用，固定一天后结束' }),
  isTrial: z.boolean().default(false).openapi({ description: 'true 是试发：只发给自己的账号看效果，一天后结束' }),
  trialId: z
    .uuid()
    .nullable()
    .default(null)
    .openapi({ description: '正式发布时必填：这台服务器上试发过的那条的 ID，类型、文字、视频、按钮、礼物要和它一样' }),
});

/** 记一条校验错误 */
type Reject = (path: string, message: string) => void;

/** 公告各部分能不能放在一起 */
function checkPublishFields(value: z.infer<typeof PublishFieldsSchema>, reject: Reject): void {
  if (value.type === 'feature' && value.minVersion === null) {
    reject('minVersion', '新功能必须填最低版本');
  }
  if (value.type === 'feature' && value.gift !== null) {
    reject('gift', '新功能不能带礼物');
  }
  if (value.type === 'gift' && value.gift === null) {
    reject('gift', '礼物类型必须填送什么');
  }
  if (value.type === 'notice') {
    for (const text of Object.values(value.texts)) {
      if (text !== undefined && (text.body === null || text.body === '')) {
        reject('texts', '通知的每种语言都要有正文');
        break;
      }
    }
  }
  if (value.gift !== null) {
    if (value.gift.points === 0 && value.gift.membershipDays === 0) {
      reject('gift', '点数和会员天数至少送一样');
    }
    if (value.action !== null) {
      reject('action', '带礼物的公告按钮固定是「领取」，不能再配跳转');
    }
    if (!GIFT_PRODUCTS.includes(value.product)) {
      reject('gift', '这个产品还不能送点数和会员');
    }
  }
}

/** 把「值 + 报错函数」形式的检查接到 Zod 上 */
function refineWith<T>(check: (value: T, reject: Reject) => void) {
  return (value: T, context: z.RefinementCtx): void =>
    check(value, (path, message) => context.addIssue({ code: 'custom', path: [path], message }));
}

/** 发布公告的请求 */
export const PublishAnnouncementSchema = PublishFieldsSchema.extend({
  recipients: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(MAX_RECIPIENTS)
    .nullable()
    .openapi({ description: '只发给这些 Logto 用户 ID；null 表示发给所有人' }),
})
  .superRefine(refineWith(checkPublishFields))
  .superRefine(
    refineWith(({ isTrial, recipients }, reject) => {
      if (isTrial && (recipients === null || recipients.length > MAX_TRIAL_RECIPIENTS)) {
        reject('recipients', `试发要写发给谁，最多 ${MAX_TRIAL_RECIPIENTS} 个账号`);
      }
    }),
  )
  .openapi('PublishAnnouncement');

/** 发布公告的请求 */
export type PublishAnnouncement = z.infer<typeof PublishAnnouncementSchema>;

/** agent 代发礼物的上限；试发也受限，正式发给所有人时还必须写结束时间 */
function checkPublisherGift(value: { gift: z.infer<typeof GiftSchema> | null; endsAt: string | null; isTrial: boolean }, reject: Reject): void {
  const { gift, endsAt, isTrial } = value;
  if (gift === null) {
    return;
  }
  if (gift.points > PUBLISHER_GIFT_MAX_POINTS || gift.membershipDays > PUBLISHER_GIFT_MAX_DAYS) {
    reject('gift', `代发的礼物最多 ${PUBLISHER_GIFT_MAX_POINTS} 点、${PUBLISHER_GIFT_MAX_DAYS} 天会员，更多请在管理端发`);
  }
  if (gift.allowsNewAccounts) {
    reject('gift', '代发的礼物只能给发布之前注册的账号，要给新账号请在管理端发');
  }
  if (!isTrial && (endsAt === null || new Date(endsAt).getTime() > Date.now() + PUBLISHER_GIFT_MAX_OPEN_DAYS * 86_400_000)) {
    reject('endsAt', `代发的礼物要写结束时间，最长 ${PUBLISHER_GIFT_MAX_OPEN_DAYS} 天`);
  }
}

/** agent 代发公告的请求：只能试发给用户自己的账号，或发给所有人，不能点名发给别的用户 */
export const PublisherAnnouncementSchema = PublishFieldsSchema.extend({
  isTrial: z.boolean().openapi({ description: 'true 只发给用户自己的试发账号看看；false 发给所有人，要带 trialId' }),
})
  .superRefine(refineWith(checkPublishFields))
  .superRefine(refineWith(checkPublisherGift))
  .openapi('PublisherAnnouncement');

/** 草稿里一种语言的文字：标题可以还空着 */
const DraftTextSchema = z.object({ title: z.string().trim().max(60), body: z.string().trim().max(300).nullable() });

/** 草稿里的数字：只管是不是整数，超没超上限到发布时再查 */
const DraftNumberSchema = z.number().int().min(0).max(1_000_000);

/** 草稿的内容：和发布请求差不多，但允许没写完；能不能发由发布接口把关 */
export const AnnouncementDraftContentSchema = z.object({
  product: z.enum(PRODUCT_CODES),
  type: z.enum(ANNOUNCEMENT_TYPES),
  targets: z.array(z.enum(['us', 'cn'])).max(2).openapi({ description: '打算发到哪几台，打开草稿时先勾上；dev 写 us' }),
  texts: z.object({ 'zh-Hans': DraftTextSchema.optional(), 'zh-Hant': DraftTextSchema.optional(), en: DraftTextSchema.optional() }),
  media: z
    .object({ us: MediaByLanguageSchema.optional(), cn: MediaByLanguageSchema.optional() })
    .nullable()
    .openapi({ description: '已经传好的视频和图片，每台服务器各有一份地址' }),
  action: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('page'), page: z.string().max(40) }),
      z.object({ kind: z.literal('web'), url: z.string().max(500) }),
    ])
    .nullable(),
  gift: z
    .object({
      points: DraftNumberSchema,
      pointsValidDays: DraftNumberSchema,
      membershipDays: DraftNumberSchema,
      allowsNewAccounts: z.boolean(),
    })
    .nullable(),
  minVersion: z.string().trim().max(20).nullable(),
  endsAt: z.iso.datetime().nullable(),
  trialIds: z
    .object({ us: z.uuid().optional(), cn: z.uuid().optional() })
    .default({})
    .openapi({ description: '这份内容在每台服务器上试发过的那条的 ID；改了内容就要清掉' }),
});

/** 存草稿的请求 */
export const SaveAnnouncementDraftSchema = AnnouncementDraftContentSchema.openapi('SaveAnnouncementDraft');

/** agent 存草稿的请求 */
export const PublisherSaveAnnouncementDraftSchema = AnnouncementDraftContentSchema.extend({
  seenUpdatedAt: z.iso
    .datetime()
    .nullable()
    .default(null)
    .openapi({ description: '要改用户改过的草稿时必填：看到的那一版的 updatedAt，对不上说明用户又改过' }),
}).openapi('PublisherSaveAnnouncementDraft');

/** 草稿的内容 */
export type AnnouncementDraftContent = z.infer<typeof AnnouncementDraftContentSchema>;

/** 一份草稿 */
export const AnnouncementDraftSchema = AnnouncementDraftContentSchema.extend({
  id: z.uuid(),
  isByAgent: z.boolean().openapi({ description: '是不是 agent 写的' }),
  updatedAt: z.iso.datetime(),
}).openapi('AnnouncementDraft');

/** 一份草稿 */
export type AnnouncementDraftDTO = z.infer<typeof AnnouncementDraftSchema>;

/** 草稿列表 */
export const AnnouncementDraftListSchema = z.object({ items: z.array(AnnouncementDraftSchema) }).openapi('AnnouncementDraftList');

/** 路径里的产品代号 */
export const AnnouncementProductParamsSchema = z.object({
  product: z.enum(PRODUCT_CODES).openapi({ param: { name: 'product', in: 'path' }, description: '产品代号' }),
});

/** 路径里的产品代号与公告 ID */
export const AnnouncementParamsSchema = AnnouncementProductParamsSchema.extend({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' }, description: '公告 ID' }),
});

/** App 取公告的查询参数 */
export const AnnouncementQuerySchema = z.object({
  version: VersionSchema.openapi({ param: { name: 'version', in: 'query' }, description: 'App 版本号', example: '1.8' }),
  language: z.enum(ANNOUNCEMENT_LANGUAGES).openapi({ param: { name: 'language', in: 'query' }, description: 'App 的界面语言' }),
});

/** 给 App 的一条公告：语言已经选好 */
export const AnnouncementSchema = z
  .object({
    id: z.uuid(),
    type: z.string().openapi({ description: 'feature / notice / greeting / gift；以后可能增加，App 不认识时按 notice 显示' }),
    minVersion: z.string().nullable().openapi({ description: '最低 App 版本；App 用它判断是不是更新上来的老用户' }),
    title: z.string(),
    body: z.string().nullable(),
    media: MediaSchema.nullable().openapi({ description: '没有当前语言能用的视频时为 null' }),
    action: ActionSchema.nullable(),
    gift: GiftSchema.omit({ allowsNewAccounts: true }).nullable(),
  })
  .openapi('Announcement');

/** 给 App 的一条公告 */
export type AnnouncementDTO = z.infer<typeof AnnouncementSchema>;

/** App 取公告的响应：按该弹的先后排好，App 取第一条没看过的 */
export const AnnouncementListSchema = z.object({ items: z.array(AnnouncementSchema) }).openapi('AnnouncementList');

/** App 报「看到了、点了什么」 */
export const AnnouncementEventSchema = z
  .object({
    event: z.enum(['shown', ...ANNOUNCEMENT_ACTIONS]).openapi({
      description:
        'shown 弹出来了，primary 点了主按钮（去看看、领取），acknowledge 点了知道了，swipe 没点按钮、直接划掉；dismiss 是老版本报的，分不清点了知道了还是划掉',
    }),
    version: VersionSchema.openapi({ description: 'App 版本号' }),
  })
  .openapi('AnnouncementEvent');

/** App 报的一次事件 */
export type AnnouncementEvent = z.infer<typeof AnnouncementEventSchema>;

/** 领礼物的结果；重复领时是当时的结果 */
export const GiftClaimResultSchema = z
  .object({
    points: z.number().int().nonnegative().openapi({ description: '送的点数，不送为 0' }),
    pointsExpiresAt: z.iso.datetime().nullable(),
    membershipDays: z.number().int().nonnegative().openapi({ description: '送的会员天数' }),
    membershipExpiresAt: z.iso.datetime().nullable().openapi({
      description: '送的会员到什么时候；没送会员、或领的人有订阅天数先存着时为 null',
    }),
    balance: z.number().int().openapi({ description: '此刻的点数余额' }),
  })
  .openapi('GiftClaimResult');

/** 领礼物的结果 */
export type GiftClaimResult = z.infer<typeof GiftClaimResultSchema>;

/** 管理端列表里的一条公告，带统计 */
export const AdminAnnouncementSchema = AnnouncementContentSchema.extend({
  id: z.uuid(),
  seq: z.number().int().openapi({ description: '翻页用的序号' }),
  product: z.string().openapi({ description: '产品代号', example: 'yadoa' }),
  type: z.enum(ANNOUNCEMENT_TYPES),
  minVersion: z.string().nullable(),
  audience: z.enum(ANNOUNCEMENT_AUDIENCES),
  recipientCount: z.number().int().nonnegative().openapi({ description: '点名发给多少人；发给所有人时为 0' }),
  createdAt: z.iso.datetime(),
  isByAgent: z.boolean().openapi({ description: '是不是 agent 代发的；false 是管理员在管理端发的' }),
  isTrial: z.boolean().openapi({ description: '是不是试发' }),
  endsAt: z.iso.datetime().nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  stats: z.object({
    shown: z.number().int().nonnegative().openapi({ description: '看到的登录用户数' }),
    primary: z.number().int().nonnegative().openapi({ description: '最后点了主按钮的登录用户数' }),
    acknowledge: z.number().int().nonnegative().openapi({ description: '最后点了知道了的登录用户数' }),
    swipe: z.number().int().nonnegative().openapi({ description: '最后没点按钮、直接划掉的登录用户数' }),
    dismiss: z.number().int().nonnegative().openapi({ description: '用老版本关掉的登录用户数，分不清点了知道了还是划掉' }),
    claimed: z.number().int().nonnegative().openapi({ description: '领到礼物的用户数' }),
    guestShown: z.number().int().nonnegative().openapi({ description: '没登录的人看到的次数，只是大概' }),
    guestPrimary: z.number().int().nonnegative(),
    guestAcknowledge: z.number().int().nonnegative(),
    guestSwipe: z.number().int().nonnegative(),
    guestDismiss: z.number().int().nonnegative().openapi({ description: '没登录的人用老版本关掉的次数，分不清点了知道了还是划掉' }),
  }),
}).openapi('AdminAnnouncement');

/** 管理端列表里的一条公告 */
export type AdminAnnouncementDTO = z.infer<typeof AdminAnnouncementSchema>;

/** 管理端：一个用户看这条公告的情况 */
export const AnnouncementReceiptSchema = z
  .object({
    seq: z.number().int(),
    userId: z.string(),
    shownAt: z.iso.datetime().nullable().openapi({ description: '第一次看到的时刻；点名发给了但还没看到时为 null' }),
    action: z.enum(ANNOUNCEMENT_ACTIONS).nullable().openapi({ description: '最后点了什么；看到了但没点时为 null' }),
    actionAt: z.iso.datetime().nullable(),
    claimedAt: z.iso.datetime().nullable(),
    appVersion: z.string().nullable(),
  })
  .openapi('AnnouncementReceipt');

/** 管理端：一个用户看这条公告的情况 */
export type AnnouncementReceiptDTO = z.infer<typeof AnnouncementReceiptSchema>;

/** 管理端：批量发送前核对名单的结果。found 已去重，label 给管理员确认是不是这个人；missing 是找不到的原文 */
export const ResolveUsersResultSchema = z
  .object({
    found: z.array(z.object({ userId: z.string(), label: z.string().openapi({ description: '昵称、用户名或邮箱' }) })),
    missing: z.array(z.string()),
  })
  .openapi('ResolveUsersResult');

/** 管理端：批量发送前核对名单的结果 */
export type ResolveUsersResult = z.infer<typeof ResolveUsersResultSchema>;
