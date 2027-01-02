/**
 * 数据库表定义（Drizzle ORM）。
 *
 * 隔离约定：本服务所有表都位于 `yado_hub` schema 下，与 yadoa、yadoi、yado_ai、logto 共用同一个 Postgres 实例
 * 但各自独占 schema，不读写其他 schema。用户只以 Logto 用户 ID 标识，不存昵称、邮箱等资料。
 *
 * 通用约定：
 * - 事件时刻用 timestamptz，对外输出 ISO 8601；
 * - 枚举列存 text 而非 pg enum，合法值由代码中的类型与 check 约束把关，值本身用 snake_case；
 * - 本文件供 drizzle-kit 单独加载，不引用业务代码。
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** 二进制列（bytea）；drizzle 没有内置，postgres.js 读出来就是 Buffer */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => 'bytea',
});

/** 本服务独占的 Postgres schema 名 */
export const DB_SCHEMA_NAME = 'yado_hub';

/** 本服务的 schema，所有表都通过 `yadoHubSchema.table()` 定义 */
export const yadoHubSchema = pgSchema(DB_SCHEMA_NAME);

/** 反馈单状态：pending 待处理，resolved 已处理 */
export const FEEDBACK_TICKET_STATUSES = ['pending', 'resolved'] as const;

/** 反馈单状态 */
export type FeedbackTicketStatus = (typeof FEEDBACK_TICKET_STATUSES)[number];

/** 反馈消息的发送方：user 用户，admin 管理员 */
export const FEEDBACK_SENDERS = ['user', 'admin'] as const;

/** 反馈消息的发送方 */
export type FeedbackSender = (typeof FEEDBACK_SENDERS)[number];

/** 用户发消息时附带的设备信息，方便排查问题；不含任何账本数据 */
export interface IFeedbackClientInfo {
  /** App 版本与构建号，例如 1.0.0 (12) */
  appVersion: string;
  /** 系统版本，例如 iOS 27.1 */
  osVersion: string;
  /** 机型标识，例如 iPhone18,1 */
  deviceModel: string;
  /** App 当前语言，例如 zh-Hans */
  locale: string;
}

/** MetricKit 诊断的类型：crash 崩溃，hang 卡顿，diskWrite 磁盘写入异常 */
export const FEEDBACK_DIAGNOSTIC_KINDS = ['crash', 'hang', 'diskWrite'] as const;

/** MetricKit 诊断的类型 */
export type FeedbackDiagnosticKind = (typeof FEEDBACK_DIAGNOSTIC_KINDS)[number];

/** 用户勾选后随消息附带的一份 MetricKit 诊断；只含精简后的摘要，原样存储 */
export interface IFeedbackDiagnostic {
  /** 诊断类型 */
  kind: FeedbackDiagnosticKind;
  /** 诊断时间，ISO 8601 UTC */
  timestamp: string;
  /** 系统版本，例如 iOS 27.1 */
  osVersion: string;
  /** App 版本（CFBundleShortVersionString），例如 1.0.0 */
  appVersion: string;
  /** 构建号，例如 12 */
  buildVersion: string;
  /** MetricKit callStackTree 的 JSON 文本；不解析，原样存储与展示 */
  callStackTree: string;
}

/**
 * 反馈对话：每个用户在每个产品下一行，用户端始终只看到这一个对话。
 *
 * 用户第一次发消息、或管理员主动发起对话时创建；管理员打开了还没发消息时，对话下没有反馈单和消息。
 */
export const feedbackConversations = yadoHubSchema.table(
  'feedback_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** 产品代号，合法值见 config/products.ts；以后会增加产品，不加 check 约束 */
    product: text('product').notNull(),
    /** 所属用户，取 Logto JWT 的 sub */
    userId: text('user_id').notNull(),
    /** 用户已读到的消息序号；序号比它大的管理员消息算用户未读 */
    userReadSeq: bigint('user_read_seq', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('feedback_conversations_product_user_uniq').on(table.product, table.userId)],
);

/**
 * 反馈单：对话在后台按轮拆分，一轮一行，只给管理端用。
 *
 * 用户发消息时，最新一单待处理就归入它，已处理就新开一单；管理员回复归入最新一单且不改状态。
 * 同一对话同一时刻最多一单待处理，由部分唯一索引兜底；所有写操作都先锁住所属对话行再进行。
 */
export const feedbackTickets = yadoHubSchema.table(
  'feedback_tickets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => feedbackConversations.id),
    status: text('status', { enum: FEEDBACK_TICKET_STATUSES }).notNull().default('pending'),
    /** 开单时间，即这一轮第一条消息的时间 */
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** 最近一次标记已处理的时间；待处理时为空 */
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    /**
     * 本单最新一条消息的序号。新消息只会归入最新一单，所以同一对话里它最大的就是最新一单；
     * 管理端列表按它倒序，也用它作分页游标。
     */
    lastMessageSeq: bigint('last_message_seq', { mode: 'number' }).notNull(),
    /** 本单最新一条消息的时间 */
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('feedback_tickets_one_pending_uniq')
      .on(table.conversationId)
      .where(sql`${table.status} = 'pending'`),
    index('feedback_tickets_conversation_idx').on(table.conversationId, table.lastMessageSeq),
    // 管理端列表按状态筛选、按最新消息倒序
    index('feedback_tickets_status_last_idx').on(table.status, table.lastMessageSeq),
    check('feedback_tickets_status_check', sql`${table.status} in ('pending', 'resolved')`),
  ],
);

/**
 * 反馈消息：只追加，发出后只补已读时间，其余不修改；只在用户注销账号时随对话整段删除。
 *
 * seq 用自增序号，既作为主键也作为排序、已读位置与分页游标；id 由客户端生成，网络重发时据此去重。
 */
export const feedbackMessages = yadoHubSchema.table(
  'feedback_messages',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /** 客户端生成的消息 ID，全局唯一 */
    id: uuid('id').notNull(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => feedbackConversations.id),
    ticketId: uuid('ticket_id')
      .notNull()
      .references(() => feedbackTickets.id),
    sender: text('sender', { enum: FEEDBACK_SENDERS }).notNull(),
    /** 纯文本正文，长度由接口校验 */
    content: text('content').notNull(),
    /** 用户消息附带的设备信息；管理员消息为空 */
    clientInfo: jsonb('client_info').$type<IFeedbackClientInfo>(),
    /** 用户勾选后随消息附带的 MetricKit 诊断；没有附带或管理员消息为空 */
    diagnostics: jsonb('diagnostics').$type<IFeedbackDiagnostic[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * 用户第一次读到这条管理员消息的时间。用户消息为空；加这一列（2027-01）之前读过的也为空，
     * 所以读没读过以对话的 user_read_seq 为准，这里只补时间。
     */
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('feedback_messages_id_uniq').on(table.id),
    // 按对话分页拉消息、统计未读
    index('feedback_messages_conversation_seq_idx').on(table.conversationId, table.seq),
    check('feedback_messages_sender_check', sql`${table.sender} in ('user', 'admin')`),
  ],
);

/**
 * 反馈图片：用户随消息发来的截图，JPEG 原始字节直接存库，不放对象存储。
 *
 * 截图里常有余额和流水，而头像用的桶是公开读的；存库就没有图片地址，只能登录后经接口取，注销时和文字在同一个事务里删。
 * 先上传、后发消息：message_id 为空表示传了还没发出去。清理规则见 modules/feedback/images.ts。
 */
export const feedbackImages = yadoHubSchema.table(
  'feedback_images',
  {
    /** 客户端生成的图片 ID，重传时沿用 */
    id: uuid('id').primaryKey(),
    /** 产品代号，合法值见 config/products.ts */
    product: text('product').notNull(),
    /** 上传的用户，取 Logto JWT 的 sub */
    userId: text('user_id').notNull(),
    /** 所属消息；还没随消息发出时为空 */
    messageId: uuid('message_id').references(() => feedbackMessages.id),
    /** 在消息里的顺序，从 0 开始 */
    position: integer('position').notNull().default(0),
    /** 像素宽，界面据此先占好位置 */
    width: integer('width').notNull(),
    /** 像素高 */
    height: integer('height').notNull(),
    /** JPEG 原始字节；过了保存期清空，只留这一行，界面显示「图片已过期」 */
    data: bytea('data'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('feedback_images_message_idx').on(table.messageId, table.position),
    // 注销时按用户删
    index('feedback_images_user_idx').on(table.userId),
    // 定时清理按时间找
    index('feedback_images_created_idx').on(table.createdAt),
  ],
);

/**
 * 用户注销时反馈单的匿名统计：只记产品、状态、时间，不含用户和正文，没有读取接口。
 *
 * 故意不存 userId、对话 ID、原反馈单 ID，也不存删除时间，避免能和某个账号关联上；id 是新生成的。
 */
export const feedbackAnonymizedTickets = yadoHubSchema.table(
  'feedback_anonymized_tickets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** 产品代号 */
    product: text('product').notNull(),
    /** 注销时反馈单的状态 */
    status: text('status', { enum: FEEDBACK_TICKET_STATUSES }).notNull(),
    /** 原反馈单的开单时间，不设默认值 */
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    /** 原反馈单最近一次标记已处理的时间；待处理时为空 */
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    /** 原反馈单最新一条消息的时间 */
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull(),
  },
  (table) => [check('feedback_anonymized_tickets_status_check', sql`${table.status} in ('pending', 'resolved')`)],
);

/**
 * 注销名单：已注销账号的 Logto 用户 ID，永久保留。
 *
 * 用户在任一芽豆 App 注销时，hub 编排注销的第一步就写入这里（见 modules/account），之后：
 * - requireAuth 拒绝该用户仍然有效的 access token（JWT 离线验签，Logto 删用户后旧 token 仍能过验签）；
 * - 发反馈消息在事务里再查一次，和注销串行，避免注销途中又写进新数据。
 *
 * 和 yado_ai、yadoA_be、yadoI_be 的 deleted_users 一样只存用户 ID 与时间，不存任何用户资料；
 * 多一列 completed_at 记录整套注销是否走完，completed_at 为空的行就是中途失败、等用户重试的注销。
 */
export const deletedUsers = yadoHubSchema.table('deleted_users', {
  /** 已注销用户，取 Logto JWT 的 sub */
  userId: text('user_id').primaryKey(),
  /** 第一次发起注销的时刻；重试不改 */
  deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
  /** 各服务的数据都删完、Logto 用户也已删除的时刻；中途失败时为空 */
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

/**
 * 数据联动授权：用户同意「把 source 产品里的某类汇总数提供给 target 产品」的记录，目前只有
 * 芽豆有物（yadoi）→ 芽豆账本（yadoa）的物品估值汇总（scope = item_value_summary）。
 *
 * 只存授权关系，不存任何汇总数据；汇总数在用户打开芽豆账本时由 hub 用机器凭证向来源产品后端现取。
 * 取消授权只记 revoked_at、不删行，同一主键再次授权时清掉 revoked_at 并重置 granted_at；
 * 用户注销时物理删除这个用户的全部行（见 modules/account）。
 * source、target、scope 以后会增加，合法值由 Zod 把关，不加 check 约束。
 */
export const dataLinks = yadoHubSchema.table(
  'data_links',
  {
    /** 授权的用户，取 Logto JWT 的 sub */
    userId: text('user_id').notNull(),
    /** 数据来源的产品代号，例如 yadoi；合法值见 config/data-links.ts */
    source: text('source').notNull(),
    /** 数据使用方的产品代号，例如 yadoa */
    target: text('target').notNull(),
    /** 授权的数据范围，例如 item_value_summary（物品购入价汇总） */
    scope: text('scope').notNull(),
    /** 最近一次授权生效的时刻：重复授权不改，撤销后再授权时更新为当时 */
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    /** 取消授权的时刻；为空表示授权有效 */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.userId, table.source, table.target, table.scope] })],
);

/** 内容审核的对象：avatar 头像图片，name 昵称 */
export const CONTENT_MODERATION_KINDS = ['avatar', 'name'] as const;

/** 内容审核的对象 */
export type ContentModerationKind = (typeof CONTENT_MODERATION_KINDS)[number];

/**
 * 内容审核记录：用户改头像、昵称时调阿里云内容安全的结论，一次审核一行，留作合规记录。
 *
 * 只存谁、什么时候、审的是什么、结论与命中的风险类别，不存图片、昵称原文和命中的词；
 * 只在配置了内容审核的服务器（广州）上才有数据。写入时顺手删掉 180 天以前的行；用户注销时删掉这个用户的全部行。
 */
export const contentModerationRecords = yadoHubSchema.table(
  'content_moderation_records',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** 提交内容的用户，取 Logto JWT 的 sub */
    userId: text('user_id').notNull(),
    /** 在哪个产品里提交的，合法值见 config/products.ts；以后会增加产品，不加 check 约束 */
    product: text('product').notNull(),
    /** 审的是头像还是昵称 */
    kind: text('kind', { enum: CONTENT_MODERATION_KINDS }).notNull(),
    /** 是否通过 */
    isAllowed: boolean('is_allowed').notNull(),
    /** 阿里云给的风险等级：high、medium、low、none */
    riskLevel: text('risk_level').notNull(),
    /** 命中的风险标签（类别名，例如 pornographic_adultContent），没命中时为空数组 */
    labels: jsonb('labels').$type<string[]>().notNull(),
    /** 阿里云的请求 ID，到控制台查同一次审核时对得上；取不到时为空 */
    requestId: text('request_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('content_moderation_records_user_idx').on(table.userId),
    index('content_moderation_records_created_idx').on(table.createdAt),
    check('content_moderation_records_kind_check', sql`${table.kind} in ('avatar', 'name')`),
  ],
);

/** 汇率表的来源：frankfurter 直接从 Frankfurter 取，mirror 从另一台 hub 的汇率接口取 */
export const EXCHANGE_RATE_SOURCES = ['frankfurter', 'mirror'] as const;

/** 汇率表的来源 */
export type ExchangeRateSource = (typeof EXCHANGE_RATE_SOURCES)[number];

/**
 * 汇率快照：hub 定时取回的整张汇率表，给芽豆账本记外币账时折算用；公开数据，不含任何用户信息。
 *
 * 每个（基准货币, 数据日期）一行并保留历史，同一数据日期再次取到时覆盖汇率、来源与取到的时刻。
 * 汇率存成「货币代码 → 十进制字符串」（1 单位基准货币 = 多少该货币），不存 JSON number，避免浮点数来回转换走样。
 */
export const exchangeRateSnapshots = yadoHubSchema.table(
  'exchange_rate_snapshots',
  {
    /** 基准货币，目前固定为 USD */
    base: text('base').notNull(),
    /** 数据日期：这张表里各汇率的日期中最新的那个 */
    date: date('date', { mode: 'string' }).notNull(),
    /** 货币代码 → 十进制字符串，含基准货币自己（"1"） */
    rates: jsonb('rates').$type<Record<string, string>>().notNull(),
    /** 这张表是从哪里取到的 */
    source: text('source', { enum: EXCHANGE_RATE_SOURCES }).notNull(),
    /** hub 取到这张表的时刻；定时任务据此判断要不要重新取 */
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.base, table.date] }),
    check('exchange_rate_snapshots_source_check', sql`${table.source} in ('frankfurter', 'mirror')`),
  ],
);

/**
 * 已停用：以前的 24 小时注销墓碑（只存 userId 的 sha256 和过期时间），已由上面的永久注销名单 deleted_users 取代，代码不再读写。
 *
 * 暂时保留表定义，是因为迁移在新镜像上线前手工执行，期间旧镜像还在读写这张表，同一次迁移删掉它会让旧镜像发反馈出错。
 * TODO: 带 deleted_users 的版本上线后，删掉这个定义并 db:generate 出 DROP TABLE 迁移。
 */
export const feedbackDeletedUsers = yadoHubSchema.table('feedback_deleted_users', {
  /** userId 的 sha256，64 位小写十六进制 */
  userHash: text('user_hash').primaryKey(),
  /** 墓碑过期时间 */
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

/** 对话行 */
export type FeedbackConversationRow = typeof feedbackConversations.$inferSelect;

/** 反馈单行 */
export type FeedbackTicketRow = typeof feedbackTickets.$inferSelect;

/** 消息行 */
export type FeedbackMessageRow = typeof feedbackMessages.$inferSelect;

/** 反馈图片行 */
export type FeedbackImageRow = typeof feedbackImages.$inferSelect;

/** 注销后保留的匿名反馈单统计行 */
export type FeedbackAnonymizedTicketRow = typeof feedbackAnonymizedTickets.$inferSelect;

/** 新增匿名反馈单统计行所需的字段 */
export type NewFeedbackAnonymizedTicket = typeof feedbackAnonymizedTickets.$inferInsert;

/** 注销名单行 */
export type DeletedUserRow = typeof deletedUsers.$inferSelect;

/** 数据联动授权行 */
export type DataLinkRow = typeof dataLinks.$inferSelect;

/** 汇率快照行 */
export type ExchangeRateSnapshotRow = typeof exchangeRateSnapshots.$inferSelect;

/**
 * 指令状态：pending 等 Mac 取走，sent 已送到 Mac 等结果，succeeded / failed 已执行，
 * expired 一直没送到（Mac 离线超过有效期）。
 */
export const AGENT_COMMAND_STATUSES = ['pending', 'sent', 'succeeded', 'failed', 'expired'] as const;

/** 指令状态 */
export type AgentCommandStatus = (typeof AGENT_COMMAND_STATUSES)[number];

/**
 * 跑 agent 的机器（目前是一台 Mac 上的 agentd）。
 *
 * agentd 每次同步时 state 整体替换为最新快照：健康状态、全局设置、可选模型、流程类型、实例、待办、自动点掉的运行（最近 14 天）。
 * 快照的结构由 modules/agents/schemas.ts 校验后写入，读出时再校验一次，版本对不上时按空快照处理。
 */
export const agentMachines = yadoHubSchema.table('agent_machines', {
  /** 机器 ID，与 AGENT_MACHINE_TOKENS 里的一致 */
  id: text('id').primaryKey(),
  agentdVersion: text('agentd_version').notNull(),
  state: jsonb('state').$type<unknown>().notNull(),
  /** 最近一次同步的时间，据此判断是否在线 */
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * agent 的运行：agentd 每次有变化就上传最新状态，按（机器, 运行 ID）覆盖。
 *
 * 只有摘要：结论、步骤状态、问题标题与判断理由；不含代码、diff 与模型原始输出。seq 是列表的排序与分页游标。
 */
export const agentRuns = yadoHubSchema.table(
  'agent_runs',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    machineId: text('machine_id').notNull(),
    /** agentd 里的运行 ID，例如 20261103-231657-b4f9 */
    runId: text('run_id').notNull(),
    instanceId: text('instance_id').notNull(),
    /** 运行状态，取值以 agentd 为准（queued、running、succeeded……），这里不加 check 约束 */
    status: text('status').notNull(),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** 完整的运行摘要，结构见 AgentRunSchema */
    data: jsonb('data').$type<unknown>().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('agent_runs_machine_run_uniq').on(table.machineId, table.runId),
    index('agent_runs_queued_idx').on(table.queuedAt),
  ],
);

/**
 * agent 的事件时间线：只追加。(machine_id, local_id) 唯一，重复上传时忽略。
 */
export const agentEvents = yadoHubSchema.table(
  'agent_events',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    machineId: text('machine_id').notNull(),
    /** agentd 本地的事件 ID；同步时 hub 回报已收到的最大值 */
    localId: bigint('local_id', { mode: 'number' }).notNull(),
    instanceId: text('instance_id'),
    runId: text('run_id'),
    type: text('type').notNull(),
    message: text('message').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('agent_events_machine_local_uniq').on(table.machineId, table.localId),
    index('agent_events_run_idx').on(table.machineId, table.runId),
    index('agent_events_at_idx').on(table.at),
  ],
);

/**
 * 管理端发给机器的指令：页面上的暂停、立即运行、建实例等。
 *
 * 只接受白名单里的类型（见 modules/agents/schemas.ts），agentd 收到后再按自己的白名单校验一遍。
 */
export const agentCommands = yadoHubSchema.table(
  'agent_commands',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    machineId: text('machine_id').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').$type<unknown>().notNull(),
    status: text('status', { enum: AGENT_COMMAND_STATUSES }).notNull().default('pending'),
    /** 执行结果的一句话说明 */
    result: text('result'),
    /** 发指令的管理员 Logto 用户 ID */
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    index('agent_commands_machine_status_idx').on(table.machineId, table.status, table.createdAt),
    check(
      'agent_commands_status_check',
      sql`${table.status} in ('pending', 'sent', 'succeeded', 'failed', 'expired')`,
    ),
  ],
);

/** 公告类型：feature 新功能，notice 通知，greeting 祝福，gift 礼物 */
export const ANNOUNCEMENT_TYPES = ['feature', 'notice', 'greeting', 'gift'] as const;

/** 公告类型 */
export type AnnouncementType = (typeof ANNOUNCEMENT_TYPES)[number];

/** 发给谁：all 所有人，users 只发给 announcement_recipients 里的用户 */
export const ANNOUNCEMENT_AUDIENCES = ['all', 'users'] as const;

/** 发给谁 */
export type AnnouncementAudience = (typeof ANNOUNCEMENT_AUDIENCES)[number];

/**
 * 用户在公告弹层上最后做了什么：primary 点主按钮（去看看、领取），acknowledge 点「知道了」，swipe 没点按钮、直接划掉。
 * dismiss 是老版本 App 报的，分不清点了「知道了」还是划掉；老版本还在用，不能删。
 */
export const ANNOUNCEMENT_ACTIONS = ['primary', 'acknowledge', 'swipe', 'dismiss'] as const;

/** 用户在公告弹层上最后做了什么 */
export type AnnouncementReceiptAction = (typeof ANNOUNCEMENT_ACTIONS)[number];

/**
 * 公告：管理端发布，App 打开时弹出。发布后不改、不删，只能停用。
 *
 * 文字、视频、跳转、礼物的结构见 modules/announcements/schemas.ts，写入前已校验。
 * 没登录的用户只记总数（guest_*），不记是谁；登录用户的记录在 announcement_receipts。
 */
export const announcements = yadoHubSchema.table(
  'announcements',
  {
    /** 公告 ID，由管理端生成：两台服务器发同一条时用同一个 ID，重发也不会多出一条 */
    id: uuid('id').primaryKey(),
    /** 自增序号，只用来翻页 */
    seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
    /** 产品代号，见 config/products.ts */
    product: text('product').notNull(),
    type: text('type', { enum: ANNOUNCEMENT_TYPES }).notNull(),
    /** 各语言的标题和正文 */
    texts: jsonb('texts').$type<unknown>().notNull(),
    /** 各语言、深浅色的视频和静态图；没有时为空 */
    media: jsonb('media').$type<unknown>(),
    /** 主按钮去哪：App 内页面或网页；没有时为空 */
    action: jsonb('action').$type<unknown>(),
    /** 礼物：送多少点、多少天会员；没有时为空 */
    gift: jsonb('gift').$type<unknown>(),
    /** 最低 App 版本；为空表示所有版本 */
    minVersion: text('min_version'),
    audience: text('audience', { enum: ANNOUNCEMENT_AUDIENCES }).notNull(),
    /** 是不是试发：只发给用户自己的账号看效果，正式发布前必须先有一条内容一样的 */
    isTrial: boolean('is_trial').notNull().default(false),
    /** 结束时刻；为空表示一直有效，直到停用 */
    endsAt: timestamp('ends_at', { withTimezone: true }),
    /** 没登录的人看到的次数；同一个人换设备会重复算，只是大概 */
    guestShownCount: integer('guest_shown_count').notNull().default(0),
    /** 没登录的人点主按钮的次数 */
    guestPrimaryCount: integer('guest_primary_count').notNull().default(0),
    /** 没登录的人点「知道了」的次数 */
    guestAcknowledgeCount: integer('guest_acknowledge_count').notNull().default(0),
    /** 没登录的人没点按钮、直接划掉的次数 */
    guestSwipeCount: integer('guest_swipe_count').notNull().default(0),
    /** 没登录的人用老版本 App 关掉的次数，分不清是点了「知道了」还是划掉 */
    guestDismissCount: integer('guest_dismiss_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** 发布的管理员，Logto 用户 ID */
    createdBy: text('created_by').notNull(),
    /** 停用时刻；为空表示没停用 */
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
    /** 停用的管理员 */
    stoppedBy: text('stopped_by'),
  },
  (table) => [
    uniqueIndex('announcements_seq_uniq').on(table.seq),
    index('announcements_product_created_idx').on(table.product, table.createdAt),
    check('announcements_type_check', sql`${table.type} in ('feature', 'notice', 'greeting', 'gift')`),
    check('announcements_audience_check', sql`${table.audience} in ('all', 'users')`),
    check('announcements_gift_check', sql`${table.type} <> 'gift' or ${table.gift} is not null`),
  ],
);

/**
 * 公告草稿：管理员或 agent 写了还没发的。只在美国 hub 存一份，发到哪台是草稿内容的一部分。
 *
 * 发布成功后由管理端删掉。不存点名发送的名单，草稿里没有用户数据，注销时不用管。
 */
export const announcementDrafts = yadoHubSchema.table(
  'announcement_drafts',
  {
    /** 发布时就用这个 ID 当公告 ID，同一份草稿不会发出两条 */
    id: uuid('id').primaryKey(),
    /** 产品代号，见 config/products.ts */
    product: text('product').notNull(),
    /** 草稿内容，允许没写完；结构见 modules/announcements/schemas.ts，写入前已校验 */
    content: jsonb('content').$type<unknown>().notNull(),
    /** 谁建的：管理员的 Logto 用户 ID，或 `agent:<名字>` */
    createdBy: text('created_by').notNull(),
    /** 最后谁改的；用户改过后 agent 不能再覆盖 */
    updatedBy: text('updated_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('announcement_drafts_product_updated_idx').on(table.product, table.updatedAt)],
);

/** 只发给一部分人的公告，发给了谁；注销时按用户删 */
export const announcementRecipients = yadoHubSchema.table(
  'announcement_recipients',
  {
    /** 自增序号，只用来翻页 */
    seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
    announcementId: uuid('announcement_id')
      .notNull()
      .references(() => announcements.id),
    userId: text('user_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.announcementId, table.userId] }),
    index('announcement_recipients_user_idx').on(table.userId),
  ],
);

/** 登录用户看公告的记录：每人每条一行，看到时写，点按钮、领礼物时更新；注销时按用户删 */
export const announcementReceipts = yadoHubSchema.table(
  'announcement_receipts',
  {
    /** 自增序号，只用来翻页 */
    seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
    announcementId: uuid('announcement_id')
      .notNull()
      .references(() => announcements.id),
    userId: text('user_id').notNull(),
    /** 第一次看到的时刻 */
    shownAt: timestamp('shown_at', { withTimezone: true }).notNull().defaultNow(),
    /** 最后点了什么；看到了但还没点（比如直接关了 App）时为空 */
    action: text('action', { enum: ANNOUNCEMENT_ACTIONS }),
    /** 最后点的时刻 */
    actionAt: timestamp('action_at', { withTimezone: true }),
    /** 领到礼物的时刻；没有礼物或还没领时为空 */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    /** 看到时的 App 版本 */
    appVersion: text('app_version').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.announcementId, table.userId] }),
    index('announcement_receipts_user_idx').on(table.userId),
    index('announcement_receipts_page_idx').on(table.announcementId, table.seq),
    check(
      'announcement_receipts_action_check',
      sql`${table.action} is null or ${table.action} in ('primary', 'acknowledge', 'swipe', 'dismiss')`,
    ),
  ],
);

/**
 * 各产品现在显示哪个皮肤（节日装饰），每个产品一行；没有这一行就是什么都不显示。
 * 皮肤画在 App 里，这里只存用哪个；两台服务器各存各的。
 */
export const appSkins = yadoHubSchema.table('app_skins', {
  /** 产品代号，见 config/products.ts */
  product: text('product').primaryKey(),
  /** 皮肤代号，见 modules/skins/schemas.ts 的 SKIN_IDS；null 表示什么都不显示 */
  skin: text('skin'),
  /** 显示到哪一天（含），按手机当地的日期算；null 表示一直显示到有人改 */
  lastDay: date('last_day', { mode: 'string' }),
  /** 最后是谁改的：管理员的 Logto 用户 ID */
  updatedBy: text('updated_by').notNull(),
  /** 最后什么时候改的 */
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 公告草稿行 */
export type AnnouncementDraftRow = typeof announcementDrafts.$inferSelect;

/** 公告行 */
export type AnnouncementRow = typeof announcements.$inferSelect;

/** 机器行 */
export type AgentMachineRow = typeof agentMachines.$inferSelect;

/** 运行行 */
export type AgentRunRow = typeof agentRuns.$inferSelect;

/** 事件行 */
export type AgentEventRow = typeof agentEvents.$inferSelect;

/** 指令行 */
export type AgentCommandRow = typeof agentCommands.$inferSelect;
