/**
 * 环境变量加载与校验。
 *
 * 校验失败时直接退出进程，避免服务带着错误配置运行。
 */
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

import { parseAccountDeletionServices, type IDownstreamService } from './account-deletion.js';
import { resolveAvatarStorage } from './avatar-storage.js';
import { splitCommaSeparated } from './comma-separated.js';
import { resolveContentModeration } from './content-moderation.js';
import { parseDataLinkSources, type DataLinkSource } from './data-links.js';

loadDotenv({ quiet: true });

/**
 * 把空字符串（含只有空白）换成 undefined。.env 里写成 `KEY=` 会得到空字符串，可选配置都先过这一步，
 * 视为未配置，避免留空的可选配置让服务启动失败。
 */
function blankToUndefined(value: unknown): unknown {
  return typeof value === 'string' && value.trim() === '' ? undefined : value;
}

/** 可选的非空字符串，留空视为未配置 */
const optionalNonEmptyString = z.preprocess(blankToUndefined, z.string().trim().min(1).optional());

/** 可选的 http(s) 地址，留空视为未配置；写了但不是合法地址时启动失败 */
const optionalHttpUrl = z.preprocess(blankToUndefined, z.url({ protocol: /^https?$/ }).trim().optional());

/** 机器凭证名单：`名字:凭证的 sha256`，逗号分隔。只存哈希，不存凭证本身；留空时谁都通不过 */
const hashedTokens = z
  .string()
  .default('')
  .refine((value) => splitCommaSeparated(value).every((item) => /^[a-z0-9][a-z0-9-]{0,39}:[0-9a-f]{64}$/.test(item)), {
    message: '格式应为 名字:sha256（64 位小写十六进制），多个用逗号分隔',
  });

/** 把校验过的机器凭证名单解析成「凭证哈希 → 名字」 */
function parseHashedTokens(value: string): ReadonlyMap<string, string> {
  return new Map(
    splitCommaSeparated(value).map((item) => {
      const [name = '', hash = ''] = item.split(':');
      return [hash, name] as const;
    }),
  );
}

/** 启动时校验配置并补齐默认值 */
const envSchema = z.object({
  /** HTTP 监听端口，与本地开发及部署端口配置保持一致 */
  PORT: z.coerce.number().int().positive().default(7791),
  /** 运行环境；生产环境用于强制关闭开发态免鉴权 */
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  /** Postgres 连接串；本服务只读写其中的 yado_hub schema */
  DATABASE_URL: z.string().min(1),

  /** Logto 的 issuer，例如 https://accounts.yado1225.top/oidc */
  LOGTO_ISSUER: z.string().min(1),
  /** 本服务在 Logto 中注册的 API resource indicator，作为 JWT 的 audience 校验 */
  LOGTO_AUDIENCE: z.string().min(1),
  /** JWKS 地址，缺省时由 issuer 推导为 {issuer}/jwks */
  LOGTO_JWKS_URL: z.string().min(1).optional(),

  /** 本地开发跳过 JWT 校验，生产环境强制失效 */
  AUTH_DEV_BYPASS: z.enum(['true', 'false']).default('false'),
  /** 开发态免鉴权时注入的用户标识，用于联调日志与按用户限流 */
  AUTH_DEV_USER_ID: z.string().min(1).default('dev-user-0001'),

  /** 管理员的 Logto 用户 ID，逗号分隔；只有这些账号能访问 /v1/admin 下的管理接口 */
  ADMIN_USER_IDS: z.string().default(''),

  /** 允许的跨域来源，逗号分隔；生产环境应配置具体域名而非 * */
  CORS_ORIGINS: z.string().min(1).default('*'),

  /** 每个用户每分钟最多发送的反馈消息数，防止连点或脚本刷接口 */
  FEEDBACK_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(10),
  /** 每个用户每天最多发送的反馈消息数 */
  FEEDBACK_RATE_LIMIT_PER_DAY: z.coerce.number().int().positive().default(100),
  /** 管理员手机上 Bark 的设备 Key（不带网址）：有新反馈时推一条提醒。留空时不推送 */
  BARK_DEVICE_KEY: optionalNonEmptyString,
  /** Bark 服务地址，留空用官方的 https://api.day.app；自建时才写 */
  BARK_SERVER: optionalHttpUrl,
  /** 点反馈提醒后打开的管理端网址，例如 https://console.yado1225.top/feedback?server=us；留空时只打开 Bark */
  FEEDBACK_NOTIFY_URL: optionalHttpUrl,

  /**
   * 允许同步 agent 状态的机器：`机器 ID:凭证的 sha256`，逗号分隔，例如 `m5-mac:3f2a…`。
   * 只存哈希，不存凭证本身；凭证由 Mac 上的 `agentctl hub setup` 生成。未配置时同步接口一律 401。
   */
  AGENT_MACHINE_TOKENS: hashedTokens,

  /**
   * 能代发公告的 agent：`名字:凭证的 sha256`，例如 `claude-mac:3f2a…`。只能调 /v1/announcement-publisher，
   * 和 AGENT_MACHINE_TOKENS 互不通用。未配置时代发接口一律 401；作废时删掉对应一项再重启。
   */
  ANNOUNCEMENT_PUBLISHER_TOKENS: hashedTokens,
  /**
   * agent 试发公告时发给谁：用户自己手机上登录的账号，Logto 用户 ID，逗号分隔。
   * 和管理员分开配：管理端和手机上用的可能不是同一个账号，而这里的账号没有管理权限。留空时发给管理员。
   */
  ANNOUNCEMENT_TRIAL_USER_IDS: z.string().default(''),

  /**
   * Logto Machine-to-Machine 应用 ID：注销账号的最后一步用它调 Management API 删除 Logto 用户。
   * 留空时真实用户注销返回 503，开发态免鉴权的假用户不受影响。
   */
  LOGTO_M2M_APP_ID: optionalNonEmptyString,
  /** Logto Machine-to-Machine 应用密钥，与 LOGTO_M2M_APP_ID 成对配置 */
  LOGTO_M2M_APP_SECRET: optionalNonEmptyString,
  /** Logto Management API 的 resource indicator；留空时用 Logto 内置值 */
  LOGTO_MANAGEMENT_RESOURCE: optionalNonEmptyString,
  /**
   * 芽豆各 App 在 Logto 的原生应用 ID，逗号分隔。注销前用重新登录验证身份时，App 交来的 ID token 的 aud
   * 必须是其中之一；留空时这种验证方式返回 503（密码和邮箱验证码不受影响）。
   */
  LOGTO_APP_IDS: z.string().default(''),

  /**
   * 注销账号时按顺序调用的下游服务：`服务名=容器内网地址`，逗号分隔，
   * 例如 `yado-ai=http://yado-ai:7790,yadoa-be=http://yadoa-be:7789,yadoi-be=http://yadoi-be:7788`。
   * 留空时真实用户注销返回 503；格式错误或与 ACCOUNT_DELETION_TOKENS 对不上时启动失败。
   */
  ACCOUNT_DELETION_SERVICES: z.string().default(''),
  /**
   * 发给每个下游服务的机器凭证：`服务名:凭证`，逗号分隔，每个服务一个且互不相同。
   * 对方的 INTERNAL_MACHINE_TOKENS 里存 `yado-hub:<凭证的 sha256>`。
   */
  ACCOUNT_DELETION_TOKENS: z.string().default(''),

  /**
   * 打开的数据联动来源，逗号分隔，目前只认 yadoi（芽豆有物的物品估值汇总）。
   * 来源后端的地址与机器凭证复用 ACCOUNT_DELETION_SERVICES / ACCOUNT_DELETION_TOKENS 里对应的服务（yadoi → yadoi-be）；
   * 留空表示不开任何联动。写了不认识的来源、重复的来源，或找不到对应服务时启动失败。
   */
  DATA_LINK_SOURCES: z.string().default(''),
  /**
   * 能用数据联动的 Logto 用户 ID，逗号分隔。留空表示所有用户都能用；填了就只有这些账号能用，
   * 其他用户看到的和没开任何来源一样。用于正式打开前先给自己的账号单独开。
   */
  DATA_LINK_USERS: z.string().default(''),

  /**
   * 汇率的备用来源：另一台 hub 的 `GET /v1/exchange-rates/latest` 完整地址。只在直接取 Frankfurter 失败时才用，
   * 给连不上境外站点的广州服务器配，例如 `https://hub-api.yado1225.top/v1/exchange-rates/latest`；留空表示没有备用来源。
   */
  EXCHANGE_RATES_MIRROR_URL: optionalHttpUrl,

  /**
   * 头像存储服务商：aliyun-oss（默认，广州服务器与 dev）或 tencent-cos（美国服务器）。
   */
  AVATAR_STORAGE: optionalNonEmptyString,
  /**
   * 头像存储子账号的 AccessKey ID（阿里云 RAM 用户的 AccessKey ID / 腾讯云子用户的 SecretId）：换头像时存文件、
   * 给审核服务生成临时下载地址、删旧头像，注销时删头像。与 AVATAR_ACCESS_KEY_SECRET 都配了才启用；
   * 没启用时换头像返回 503，注销时跳过删头像。
   */
  AVATAR_ACCESS_KEY_ID: optionalNonEmptyString,
  /** 头像存储子账号的 AccessKey Secret（腾讯云 SecretKey），与 AVATAR_ACCESS_KEY_ID 成对配置 */
  AVATAR_ACCESS_KEY_SECRET: optionalNonEmptyString,
  /** 头像所在的环境文件夹：dev 或 prod；启用头像存储时必填 */
  AVATAR_ENV: optionalNonEmptyString,
  /** 头像所在的桶：阿里云默认 yado-avatars（广州）；腾讯云必填，带 APPID，例如 yado-avatars-1250000000 */
  AVATAR_BUCKET: optionalNonEmptyString,
  /** 桶所在地域：阿里云不带 oss- 前缀，默认 cn-guangzhou；腾讯云必填，例如 na-siliconvalley */
  AVATAR_REGION: optionalNonEmptyString,
  /** 头像公开访问地址：阿里云默认 https://avatar.yado1225.top（CDN 域名）；腾讯云默认是桶的默认域名 */
  AVATAR_PUBLIC_BASE_URL: optionalNonEmptyString,

  /**
   * 内容审核（阿里云内容安全）的 RAM 用户 AccessKey ID：改头像、昵称时先审再存。只给中国大陆的服务器配；
   * 与 CONTENT_MODERATION_ACCESS_KEY_SECRET 都配了才启用，没启用时不经审核直接保存。
   */
  CONTENT_MODERATION_ACCESS_KEY_ID: optionalNonEmptyString,
  /** 内容审核的 RAM 用户 AccessKey Secret，与 CONTENT_MODERATION_ACCESS_KEY_ID 成对配置 */
  CONTENT_MODERATION_ACCESS_KEY_SECRET: optionalNonEmptyString,
  /** 内容审核的接入地域，默认 cn-shanghai（请求发到 green-cip.{地域}.aliyuncs.com） */
  CONTENT_MODERATION_REGION: optionalNonEmptyString,
});

/** 只对通过校验的环境变量继续初始化，避免错误配置进入运行阶段 */
const parsed = envSchema
  .superRefine((value, context) => {
    const avatarStorage = resolveAvatarStorage(value);
    if (!avatarStorage.ok) {
      context.addIssue({ code: 'custom', path: ['AVATAR_ENV'], message: avatarStorage.message });
    }
    const contentModeration = resolveContentModeration(value);
    if (!contentModeration.ok) {
      context.addIssue({ code: 'custom', path: ['CONTENT_MODERATION_REGION'], message: contentModeration.message });
    }
    const result = parseAccountDeletionServices(value.ACCOUNT_DELETION_SERVICES, value.ACCOUNT_DELETION_TOKENS);
    if (!result.ok) {
      context.addIssue({ code: 'custom', path: ['ACCOUNT_DELETION_SERVICES'], message: result.message });
      return;
    }
    // 联动来源要用到下游服务的地址与凭证，所以必须在服务列表解析成功之后再校验
    const dataLinkResult = parseDataLinkSources(value.DATA_LINK_SOURCES, result.services);
    if (!dataLinkResult.ok) {
      context.addIssue({ code: 'custom', path: ['DATA_LINK_SOURCES'], message: dataLinkResult.message });
    }
  })
  .safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  console.error(`环境变量校验失败：\n${details}\n请参考 .env.example 补全配置。`);
  process.exit(1);
}

/** 已通过校验并补齐默认值的原始配置，供下方派生运行时选项 */
const raw = parsed.data;
/** 生产环境标识，作为开发态免鉴权的强制关闭条件 */
const isProduction = raw.NODE_ENV === 'production';
/** 去掉末尾 `/` 的 Logto issuer，JWKS、token 与 Management API 地址都以它为基础拼接 */
const logtoIssuerBase = raw.LOGTO_ISSUER.replace(/\/$/, '');

/** 已在 superRefine 里校验过，这里解析必然成功；保险起见失败时按未配置处理 */
const accountDeletionServicesResult = parseAccountDeletionServices(
  raw.ACCOUNT_DELETION_SERVICES,
  raw.ACCOUNT_DELETION_TOKENS,
);

/** 同样已在 superRefine 里校验过；服务列表或来源解析失败时按没开任何联动处理，只是兜底，正常到不了这里 */
const dataLinkSourcesResult = accountDeletionServicesResult.ok
  ? parseDataLinkSources(raw.DATA_LINK_SOURCES, accountDeletionServicesResult.services)
  : null;
/** 打开的联动来源 → 来源后端的下游服务 */
const dataLinkSources: ReadonlyMap<DataLinkSource, IDownstreamService> =
  dataLinkSourcesResult !== null && dataLinkSourcesResult.ok
    ? dataLinkSourcesResult.sources
    : new Map<DataLinkSource, IDownstreamService>();

/** 已在 superRefine 里校验过，这里解析必然成功；保险起见失败时按未启用处理 */
const avatarStorageResult = resolveAvatarStorage(raw);

/** 已在 superRefine 里校验过，这里解析必然成功；保险起见失败时按未启用处理 */
const contentModerationResult = resolveContentModeration(raw);

/** 供全服务使用的已校验配置及派生选项；包含连接串与密钥，不可整体写入日志 */
export const env = {
  ...raw,
  isProduction,
  /** JWKS 实际地址 */
  logtoJwksUrl: raw.LOGTO_JWKS_URL ?? `${logtoIssuerBase}/jwks`,
  /**
   * Logto Management API 配置：两个 M2M 凭证都配置时才可用，否则为 null。
   * tokenUrl 用于换取 M2M access token；apiBaseUrl 是 Management API 根地址，
   * 位于 Logto 域名根下的 /api（issuer 去掉末尾的 /oidc）。
   */
  logtoManagement:
    raw.LOGTO_M2M_APP_ID !== undefined && raw.LOGTO_M2M_APP_SECRET !== undefined
      ? {
          tokenUrl: `${logtoIssuerBase}/token`,
          apiBaseUrl: `${logtoIssuerBase.replace(/\/oidc$/, '')}/api`,
          resource: raw.LOGTO_MANAGEMENT_RESOURCE ?? 'https://default.logto.app/api',
          appId: raw.LOGTO_M2M_APP_ID,
          appSecret: raw.LOGTO_M2M_APP_SECRET,
        }
      : null,
  /** 注销账号时按顺序调用的下游服务；未配置时为空 */
  accountDeletionServices: accountDeletionServicesResult.ok ? accountDeletionServicesResult.services : [],
  /** 允许的 App 在 Logto 的应用 ID 集合，用来校验重新登录的 ID token 的 aud；未配置时为空 */
  logtoAppIds: new Set(splitCommaSeparated(raw.LOGTO_APP_IDS)),
  /** 打开的数据联动来源 → 来源后端的下游服务（带地址与机器凭证）；没配时为空 Map。含凭证，不可写入日志 */
  dataLinkSources,
  /** 能用数据联动的用户 ID 集合；为空表示所有用户都能用 */
  dataLinkUserIds: new Set(splitCommaSeparated(raw.DATA_LINK_USERS)),
  /** 头像存储（阿里云 OSS 或腾讯云 COS）配置；两个 AccessKey 都配了才有值，否则为 null（换头像返回 503、注销跳过删头像）。含密钥，不可写入日志 */
  avatarStorage: avatarStorageResult.ok ? avatarStorageResult.storage : null,
  /** 内容审核配置；两个 AccessKey 都配了才有值，否则为 null（头像、昵称不经审核直接保存）。含密钥，不可写入日志 */
  contentModeration: contentModerationResult.ok ? contentModerationResult.config : null,
  /**
   * 是否启用开发态免鉴权。
   * 生产环境无论如何配置都为 false，防止误开导致接口裸奔。
   */
  isDevAuthBypassEnabled: raw.AUTH_DEV_BYPASS === 'true' && !isProduction,
  /** 管理员用户 ID 集合；未配置时为空，任何人都不是管理员 */
  adminUserIds: new Set(splitCommaSeparated(raw.ADMIN_USER_IDS)),
  /** 试发公告发给哪些用户 ID；没配时用管理员名单 */
  announcementTrialUserIds: splitCommaSeparated(raw.ANNOUNCEMENT_TRIAL_USER_IDS || raw.ADMIN_USER_IDS),
  /** 凭证哈希 → 机器 ID；未配置时为空，任何机器都不能同步 */
  agentMachineTokens: parseHashedTokens(raw.AGENT_MACHINE_TOKENS),
  /** 凭证哈希 → 代发公告的 agent 名字；未配置时为空，谁都不能代发 */
  announcementPublisherTokens: parseHashedTokens(raw.ANNOUNCEMENT_PUBLISHER_TOKENS),
} as const;

if (raw.AUTH_DEV_BYPASS === 'true' && isProduction) {
  console.warn('检测到 AUTH_DEV_BYPASS=true，但当前为生产环境，已强制忽略该配置。');
}

if ((raw.LOGTO_M2M_APP_ID === undefined) !== (raw.LOGTO_M2M_APP_SECRET === undefined)) {
  console.warn('LOGTO_M2M_APP_ID 与 LOGTO_M2M_APP_SECRET 只配了一个，按未配置处理：真实用户注销会返回 503。');
}

for (const result of [avatarStorageResult, contentModerationResult]) {
  if (result.ok && result.warning !== null) {
    console.warn(result.warning);
  }
}
