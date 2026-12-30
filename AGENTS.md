# yado_hub 项目规则

本文件适用于 yado_hub 仓库（Node.js + TypeScript 的通用业务服务），是 Codex、Kiro CLI、
Claude Code 及其他代码 Agent 的项目规则唯一来源。

工程约定与 [yado_ai](../yado_ai) / [yadoA_be](../yadoAssets/yadoA_be) 保持一致。本服务是芽豆各产品的
**公共服务后端**：各产品都要用的功能（第一个是意见反馈）统一放这里，不为单个功能另开服务；AI 相关的放 yado_ai。
数据放在 `yado_hub` schema；用户只以 Logto 用户 ID 标识，不存昵称、邮箱等资料。

## Agent 与 Skill 使用边界

- 本仓库是个人项目，不适用 Webull 工作流。
- 禁止调用或遵循任何名称以 `wb-` 开头的 skill，包括但不限于 `wb-commit`、
  `wb-code-review`、`wb-create-git-branch`、`wb-mr`、`wb-read-prd` 和 `wb-test-gen`。
- Git 提交、代码审查、分支和需求处理应遵循用户当次指令与本文件规则，不套用 Webull
  的需求单号、分支名、提交信息或 MR 规范。

## 语言

- 对话回复、文档、代码注释统一用中文。
- 代码标识符（变量、函数、类型、配置键）用英文。

## 注释规范

- 新增或修改变量、常量、函数和方法时，尽量使用中文 `/** */` 注释说明其业务含义、
  职责或关键约束。
- 声明级注释优先使用 `/** */`，不要用 `//` 代替；流程说明或局部实现细节可以使用 `//`。
- 注释应解释“为什么”或业务语义，不要只是重复代码本身。

## 技术栈边界

- 框架为 Hono，不要引入 Express / NestJS / Fastify 的写法或中间件。
- 校验为 Zod（v4），业务 schema 一律从 `@hono/zod-openapi` 导入的 `z`，确保版本一致。
- 不要自行安装新依赖或引入新框架，需先与维护者确认。

## 类型安全

- 禁止 `any`。外部不可信数据用 `unknown` 或 schema 校验后再使用。
- 禁止 `@ts-ignore`；确有必要时用 `@ts-expect-error` 并写明原因。
- 禁止用 `as` 掩盖真实的类型不匹配，禁止 `as unknown as T`。
- 导出的函数、类型必须显式标注参数与返回值类型。
- `tsconfig` 已开启 `strict` 与 `noUncheckedIndexedAccess`，不要为消除报错而放宽配置。

## 命名

| 类型 | 规则 | 示例 |
| --- | --- | --- |
| 文件、目录 | kebab-case 或小写 | `admin-routes.ts`, `rate-limit.ts` |
| 变量、函数 | camelCase | `sendUserMessage`, `requireAdmin` |
| 布尔变量 | is/has/should 前缀 | `isProduction`, `isAdmin` |
| 常量 | UPPER_SNAKE_CASE | `MESSAGE_MAX_LENGTH` |
| 接口 | PascalCase + `I` 前缀 | `IErrorBody` |
| 类型别名、Schema | PascalCase | `AppErrorStatus`, `SendUserMessageSchema` |

## 分层职责

```
modules/<功能>/schemas.ts        Zod 契约：请求与对外响应，用户端与管理端共用
modules/<功能>/service.ts        数据读写与业务规则
modules/<功能>/routes.ts         用户端路由，挂在 /v1/<功能> 下，产品代号作为路径参数 {product}
modules/<功能>/admin-routes.ts   管理端路由，由 modules/admin 挂到 /v1/admin/<功能>
modules/admin/index.ts          管理端汇总与管理入口状态，可以引用各功能的 service
modules/links/                  数据联动 /v1/links：用户授权记录（data_links），授权后用 ACCOUNT_DELETION_* 里对应服务的机器凭证调来源后端的内部汇总接口；路径用 {source}/{target}，不按 {product}
modules/exchange-rates/         汇率 GET /v1/exchange-rates/latest：公开接口（不登录），定时任务（refresh.ts）每 6 小时检查、超过 12 小时就从
                                Frankfurter 重新取（sources.ts），取不到时用 EXCHANGE_RATES_MIRROR_URL（另一台 hub）；整表存 exchange_rate_snapshots
modules/announcements/          公告 /v1/announcements：管理端发布，App 打开时弹出。没登录只能取发给所有人的、只记总数；登录后按人记看过没有、点了什么。
                                礼物由 hub 判断能不能领，再调 yado_ai 的内部接口入账；视频和图片存头像同一个桶
modules/skins/                  皮肤（节日装饰）/v1/skins：管理端指定显示哪个、到哪天，App 打开和回到前台时来取；皮肤画在 App 里，能选的登记在 schemas.ts 的 SKIN_IDS
modules/profile/                个人资料 /v1/profile：换头像（App 交 JPEG，hub 存对象存储（广州阿里云 OSS、美国腾讯云 COS）→ 审核 → 写 Logto → 删旧头像）、改昵称（审核 → 写 Logto）；
                                配了 CONTENT_MODERATION_*（只有广州）时先过阿里云内容安全再写，审核记录存 content_moderation_records（180 天）；
                                Logto 账户中心里头像、昵称对用户只读，只能经这里改
modules/account/                注销账号 DELETE /v1/account：各 App 注销只调这里，hub 编排「注销名单 → 各功能数据 → 各下游服务的
                                内部删除接口 → 删 Logto 用户」（deletion.ts），可以引用各功能的 service；注销前验证身份、发一次性注销票据
                                （verification.ts），注销前数据汇总（summary.ts，并行调各下游的 GET /internal/v1/users/{userId}/summary）
config/products.ts              已接入的产品代号
config/account-deletion.ts      注销时要调用的下游服务列表（ACCOUNT_DELETION_SERVICES / ACCOUNT_DELETION_TOKENS）的解析
db/                             Drizzle 表定义（yado_hub schema）与连接池
shared/                         跨功能通用能力
middleware/                     请求级横切逻辑（鉴权、管理员、限流）
```

- 新增功能：建 `modules/<功能>/`，在 `app.ts` 中加一行 `app.route('/v1/<功能>', ...)`；有管理端时在
  `modules/admin/index.ts` 中加一行 route。
- 接入新产品：在 `config/products.ts` 的 `PRODUCT_CODES` 中加一项，不需要改功能代码。
- hub 里新增按用户存数据的功能：在 `modules/account/service.ts` 的编排里加上它的删除；新的产品后端要随注销删数据：
  它实现 `DELETE /internal/v1/users/{userId}`，hub 的 `ACCOUNT_DELETION_SERVICES` / `ACCOUNT_DELETION_TOKENS` 各加一项。
- 功能之间不互相 import（汇总各功能的 `modules/admin`、`modules/account` 除外），需要复用的逻辑下沉到 `shared/`。

## 接口约定

- 错误响应统一为 `{ code, message, details? }`，由 `shared/errors.ts` 的 `AppError` 与全局
  `onError` 产出，不要在路由里手写错误结构。
- 时刻字段对外输出 ISO 8601。
- `openapi.json` 是与 iOS 客户端之间的契约，新增路由必须用 `app.openapi()` 定义，不要用裸 `app.get()`。
- 列表接口用「before 游标 + limit」分页，游标是自增序号，响应带 `nextBefore`。

## 安全红线

- 用户端路由**必须**在 `createRoute` 的 `middleware` 字段挂 `requireAuth`；管理端路由依次挂
  `requireAuth` 与 `requireAdmin`。不要改用 `app.use('/*', ...)`：子应用挂载后该通配不匹配模块根路径，
  会造成接口绕过鉴权。
- 例外：`/v1/agents` 下的同步接口只给 Mac 上的 agentd 调用，挂 `requireMachine`（机器凭证），不挂 Logto
  鉴权。凭证只在 `AGENT_MACHINE_TOKENS` 存 sha256；不要把其他接口挂到机器凭证上。
- 例外：`/v1/announcement-publisher` 给用户的 agent 代发公告用，挂 `requireAnnouncementPublisher`，凭证在 `ANNOUNCEMENT_PUBLISHER_TOKENS`
  （只存 sha256，和 `AGENT_MACHINE_TOKENS` 互不通用）。只能存草稿、发、停用、看总数：不要加会返回用户 ID、用户资料的接口，不要让它点名发给别的用户，
  不要放宽礼物上限和每天的额度（`schemas.ts` 的 `PUBLISHER_*`、`service.ts` 的 `PUBLISHER_DAILY_*`），除非用户明确要求。
- 例外：`/v1/exchange-rates` 下是公开的汇率数据，不含任何用户数据，不挂鉴权（没登录、离线模式的用户也要记外币账）；
  不要往这个模块里加按用户读写的接口。
- 例外：`/v1/announcements/{product}` 和 `/v1/announcements/{product}/{id}/guest-events` 不挂鉴权（没登录的人也要收到公告），
  只返回发给所有人的公告、只加总数；不要让它们收账号或设备标识，也不要返回点名发送的公告。
- 例外：`/v1/skins/{product}` 不挂鉴权（没登录的人也要看到节日装饰），只返回皮肤代号和日期，不要让它收账号或设备标识。
- `requireAuth` 会拒绝注销名单（`yado_hub.deleted_users`）里的用户；只有 `/v1/account` 下的注销相关接口（`DELETE /v1/account`、
  注销前验证身份、注销前数据汇总）用 `requireAuthIncludingDeleted`，使注销中途失败的用户可以重新验证并重试。
  注销的步骤失败要立即停下并返回错误，不要吞掉错误继续删 Logto 用户。
- 反馈图片里常有余额和流水：只存数据库（`feedback_images`），只能登录后经接口取，不要放进头像那个公开读的桶，也不要生成能转发的地址。
- 改头像、昵称时，没审过的图片不能有公开地址：文件名用随机 UUID，审核通过、写进 Logto 之后才把地址交给 App；
  送审用的是对象存储的临时下载地址（带签名），不能写进日志。审核记录只存结论和风险类别，不存图片、昵称原文和命中的词。
- `ACCOUNT_DELETION_TOKENS` 是 hub 调下游服务内部接口的凭证明文，只能放在请求头里发给对应的服务，不要写进日志或错误响应。
- `DELETE /v1/account` 必须先校验注销票据（`X-Account-Deletion-Ticket`）；验证身份时收到的密码、验证码、ID token 只转给 Logto 或本地验签，
  不落库、不写日志、不进错误响应；票据只在内存里存 sha256。
- agent 同步只存摘要：不要扩展成接收代码、diff、模型原始输出或本机路径。页面能发给 Mac 的指令只限
  `modules/agents/schemas.ts` 中的白名单，新增指令要两边（hub 与 yado_agents）一起评估。
- 用户端查询一律按当前用户过滤，只能读写自己的数据。
- **日志不记录用户提交的正文**（反馈内容属于用户隐私），只记录功能、用户 ID、耗时与错误类型。
- 不要在日志或错误响应中输出 token、密钥、完整 JWT 内容。
- 不要提交 `.env`；新增配置项同步补充到 `.env.example` 与 `deploy/env.production.example`。

## 改动前后

- 改动运行时行为后，至少执行 `pnpm run typecheck` 与 `pnpm run build`。
- 改表结构后用 `pnpm run db:generate` 生成迁移并提交；不要用 `drizzle-kit push`。迁移不进流水线，需手工执行。
- 新增或修改接口后，实际启动服务验证，不要只依据类型检查就宣称完成。
- 输出完整可运行代码，不要留 `// ...` 之类的省略片段；确实无法实现的占位需显著标注并在回复中说明。
- 改动上线时需要额外操作的（加环境变量、改 nginx、执行 SQL 等），一条一行写进 `deploy/pending.md`，发布流程会照着做，做完挪进 `deploy/releases/`。

## 经验

动手改代码前先读 `docs/agent-lessons/` 下的文件：以前的 agent 犯过的错总结成的规则，由 yado_agents 自动维护。
