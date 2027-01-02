# yado_hub

芽豆系列产品（yadoA、yadoI……）的公共服务后端：各产品都要用的功能（意见反馈、以后的公告、版本检查等）
统一放在这里，不为单个功能另开服务；AI 相关的在 [yado_ai](../yado_ai)。客户端为 iOS，本服务只提供 REST 接口与
OpenAPI 契约。

- 当前功能：
  - 意见反馈，设计见 [意见反馈设计](./docs/feedback-design.md)。
  - 注销账号：所有芽豆 App 共用一个 Logto 账号，注销统一由 hub 编排，删完各服务的数据后再删 Logto 用户，见下文「注销账号」。
  - 汇率：公开的 `GET /v1/exchange-rates/latest`，给芽豆账本记外币账折算用，不用登录。数据来自 [Frankfurter](https://frankfurter.dev)（免费、可商用、不要求署名），
    hub 定时取回存库，见下文「汇率」。
  - Agent 管理：Mac 上的 agentd（[yado_agents](../yado_agents)）每分钟来问一次有没有指令，有变化或每小时把状态摘要同步上来，管理端看运行结果、
    改实例与设置都经这里转成指令交给 agentd 执行。hub 不跑流程，只存摘要（不存代码、diff、模型原始输出）。
- 数据放在 `yado` 库的 `yado_hub` schema；用户只以 Logto 用户 ID 标识，不存昵称、邮箱等资料。

技术栈与工程约定和 [yado_ai](../yado_ai)、[yadoA_be](../yadoAssets/yadoA_be) 保持一致（Node.js 22、Hono、
Zod + @hono/zod-openapi、Drizzle、PostgreSQL 16、Logto JWKS 验签），工程规则见 [AGENTS.md](./AGENTS.md)。

## 目录结构

```
src/
├── index.ts                    启动入口
├── app.ts                      组装路由、健康检查、OpenAPI 文档
├── config/env.ts               环境变量校验
├── config/products.ts          已接入的产品代号
├── config/account-deletion.ts  注销时要调用的下游服务列表与凭证的解析
├── config/data-links.ts        数据联动来源（DATA_LINK_SOURCES）的解析，复用上面的下游服务
├── config/avatar-storage.ts    头像存储（AVATAR_*，阿里云 OSS 或腾讯云 COS）的解析
├── config/content-moderation.ts 阿里云内容审核（CONTENT_MODERATION_*）的解析
├── db/                         Drizzle 表定义（yado_hub schema）与连接池
├── middleware/
│   ├── auth.ts                 Logto JWT 校验，拒绝注销名单里的用户
│   ├── admin.ts                管理员校验（ADMIN_USER_IDS）
│   ├── machine.ts              机器凭证校验：agentd（AGENT_MACHINE_TOKENS）、代发公告（ANNOUNCEMENT_PUBLISHER_TOKENS）
│   └── rate-limit.ts           按用户限流
├── shared/                     统一错误、OpenAPIHono 工厂、注销名单读写、Logto JWKS 验签、Logto Management API 客户端、
│                               对象存储的公共部分（object-storage.ts）、阿里云 OSS 的 V4 签名与请求（oss.ts）、
│                               腾讯云 COS 的签名与请求（cos.ts）、阿里云内容安全的 RPC 签名与审核请求（aliyun-green.ts）
└── modules/
    ├── admin/index.ts          管理端汇总：GET /v1/admin/status，挂载各功能管理端
    ├── account/                注销账号 /v1/account（验证身份、数据汇总、注销）
    │   ├── deletion.ts         编排：注销名单 → 意见反馈 → 数据联动授权 → 审核记录 → 头像 → 各下游服务 → Logto（不依赖数据库，可单独测试）
    │   ├── verification.ts     注销前验证身份、一次性注销票据（内存，不依赖数据库，可单独测试）
    │   ├── summary.ts          注销前各产品数据量汇总：并行调各下游的只读 summary 接口（可单独测试）
    │   ├── service.ts          把编排、验证、汇总接上配置、数据库与 Logto
    │   └── routes.ts           路由
    ├── exchange-rates/         汇率 /v1/exchange-rates（公开）
    │   ├── schemas.ts          响应契约，Frankfurter 与备用来源响应的校验 schema
    │   ├── sources.ts          取 Frankfurter、失败时取备用来源，过滤成只含法币的表并校验（不依赖数据库与环境变量，可单独测试）
    │   ├── refresh.ts          定时刷新：每 6 小时检查，超过 12 小时就重新取（不依赖数据库，可单独测试）
    │   ├── service.ts          汇率快照（exchange_rate_snapshots）读写、内存缓存，把定时刷新接上配置与数据库
    │   └── routes.ts           GET /v1/exchange-rates/latest
    ├── announcements/          公告 /v1/announcements
    │   ├── select.ts           按版本、语言、类型先后挑公告（不依赖数据库，可单独测试）
    │   ├── gift.ts             礼物：谁能领、让 yado_ai 入账（不依赖数据库，可单独测试）
    │   ├── media.ts            公告的视频和静态图，存进头像同一个桶（不依赖数据库，可单独测试）
    │   ├── recipients.ts       批量发送前核对名单（不依赖数据库，可单独测试）
    │   ├── service.ts          发布、停用、记谁看了点了什么、领礼物、统计
    │   ├── schemas.ts          请求与响应契约
    │   ├── routes.ts           用户端路由
    │   ├── drafts.ts           公告草稿，管理端和 agent 共用
    │   ├── publisher-routes.ts agent 代发：/v1/announcement-publisher/...
    │   └── admin-routes.ts     管理端：/v1/admin/announcements/...
    ├── skins/                  皮肤（节日装饰）/v1/skins
    │   ├── schemas.ts          请求与响应契约，各产品能选的皮肤（SKIN_IDS）
    │   ├── service.ts          设置（app_skins）读写、到期判断、填写检查
    │   ├── routes.ts           GET /v1/skins/{product}，不用登录
    │   └── admin-routes.ts     管理端：GET、POST /v1/admin/skins/{product}
    ├── profile/                个人资料 /v1/profile：换头像、改昵称，广州先过内容审核
    │   ├── avatar.ts           换头像（存对象存储 → 审核 → 写 Logto → 删旧头像）、注销时删头像（不依赖数据库与环境变量，可单独测试）
    │   ├── name.ts             改昵称（审核 → 写 Logto，不依赖数据库与环境变量，可单独测试）
    │   ├── moderation-records.ts 审核记录（content_moderation_records）的读写，保留 180 天
    │   ├── service.ts          接上配置、Logto、内容审核与数据库；同一用户的换头像按顺序执行
    │   ├── schemas.ts          请求与响应契约
    │   └── routes.ts           PUT /v1/profile/{product}/avatar、PUT /v1/profile/{product}/name
    ├── links/                  数据联动 /v1/links：授权记录与向来源后端取汇总
    │   ├── schemas.ts          请求与响应契约，来源后端响应的校验 schema
    │   ├── summary.ts          取汇总、判断能不能取、拼联动列表（不依赖数据库与环境变量，可单独测试）
    │   ├── service.ts          授权记录（data_links）的读写
    │   └── routes.ts           用户端：/v1/links/{source}/{target}/...
    └── feedback/               意见反馈
        ├── schemas.ts          请求与响应契约
        ├── service.ts          对话、反馈单、消息的读写与规则
        ├── images.ts           图片的上传、随消息发出、读取与定时清理
        ├── notify.ts           有新反馈时推到管理员手机（Bark）
        ├── dto.ts              数据库行转响应
        ├── routes.ts           用户端：/v1/feedback/{product}/...
        └── admin-routes.ts     管理端：/v1/admin/feedback/...
    └── agents/                 Agent 管理
        ├── schemas.ts          同步契约（与 yado_agents 的 src/sync/schemas.ts 对应）、指令白名单、管理端响应
        ├── service.ts          存同步上来的快照、事件、运行，指令的收发与过期
        ├── routes.ts           agentd 用：GET /v1/agents/check、POST /v1/agents/sync（机器凭证）
        └── admin-routes.ts     管理端：/v1/admin/agents/...
```

## 快速开始

```bash
pnpm install
cp .env.example .env
# 本地调试可在 .env 中设置 AUTH_DEV_BYPASS=true 跳过 JWT 校验；
# 同时把 ADMIN_USER_IDS 设为 AUTH_DEV_USER_ID（dev-user-0001）即可调试管理端
# 数据库复用 yadoA_be / yadoI_be 的本地 yado-postgres 容器（在 yadoA_be 目录 docker compose up -d）
pnpm run db:migrate
pnpm run dev
```

服务地址 `http://localhost:7791`，健康检查 `/health`，接口文档 `/openapi.json`。

## 接口

公开（不用登录）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/skins/{product}` | 现在显示哪个皮肤、到哪天，不用登录；`skin` 为 null 时什么都不显示 |
| GET | `/v1/announcements/{product}?version=&language=` | 公告：只有发给所有人的，见下文「公告」 |
| POST | `/v1/announcements/{product}/{id}/guest-events` | 没登录的人看到、点了公告，只加总数 |
| GET | `/v1/exchange-rates/latest` | 最新汇率表（USD 为基准，汇率是十进制字符串），带 `Cache-Control: public, max-age=3600`，见下文「汇率」 |

用户端（必须登录，`{product}` 为 `yadoa` / `yadoi`）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/feedback/{product}/messages?before=&limit=` | 拉消息，序号倒序 |
| POST | `/v1/feedback/{product}/messages` | 发消息，同一 `id` 重发幂等 |
| PUT | `/v1/feedback/{product}/images/{id}` | 传一张反馈图片：请求体是 JPEG 原始字节（≤1 MiB），传完发消息时在 `imageIds` 里带上，每条最多 4 张 |
| GET | `/v1/feedback/{product}/images/{id}` | 读自己发的图片，返回 JPEG |
| POST | `/v1/feedback/{product}/read` | 标记已读到 `seq` |
| GET | `/v1/feedback/{product}/unread` | 未读条数 |
| GET | `/v1/account/summary` | 注销前各产品的数据量汇总（并行调各下游，某个失败只标那一项），见下文「注销账号」 |
| POST | `/v1/account/verification/email-code` | 注销前验证身份：把验证码发到 Logto 里的主邮箱 |
| POST | `/v1/account/verification` | 注销前验证身份：密码、邮箱验证码或重新登录的 ID token 三选一，通过后返回 10 分钟有效的注销票据 |
| DELETE | `/v1/account` | 注销账号：必须带 `X-Account-Deletion-Ticket`；删除各服务的数据和 Logto 用户，可重复调用，见下文「注销账号」 |
| GET | `/v1/links` | 数据联动列表：只列 `DATA_LINK_SOURCES` 里打开的来源，每项带是否已授权；没配时 `{"links": []}`，见下文「数据联动」 |
| PUT | `/v1/links/yadoi/yadoa` | 授权芽豆有物给芽豆账本提供物品购入价汇总；可重复调用 |
| DELETE | `/v1/links/yadoi/yadoa` | 取消授权；可重复调用，来源没开也能取消 |
| GET | `/v1/links/yadoi/yadoa/item-value-summary` | 取汇总：在用、退役物品的购入价合计与件数，加 `fetchedAt` |
| GET | `/v1/announcements/{product}/mine?version=&language=` | 公告：发给所有人的加上点名发给我的 |
| POST | `/v1/announcements/{product}/{id}/events` | 看到了公告、点了什么，按人记 |
| POST | `/v1/announcements/{product}/{id}/claim` | 领公告里的礼物，不会重复入账 |
| PUT | `/v1/profile/{product}/avatar` | 换头像：请求体是 JPEG 原始字节（`Content-Type: image/jpeg`，≤1 MiB），返回 `avatarUrl`，已写进 Logto，见下文「头像与昵称」 |
| PUT | `/v1/profile/{product}/name` | 改昵称：`{"name": "…" \| null}`，返回写进 Logto 的 `name` |

管理端（`ADMIN_USER_IDS` 中的账号）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/admin/status` | 是否管理员、待处理反馈单数、agent 待办数；任何登录用户都可调用 |
| GET | `/v1/admin/feedback/tickets?status=&product=&before=&limit=` | 反馈单列表 |
| POST | `/v1/admin/feedback/conversations` | 主动发起对话：按产品和用户 ID 打开对话，没有就建一个空的 |
| GET | `/v1/admin/feedback/conversations/{id}` | 对话、用户读到哪条与全部反馈单 |
| GET | `/v1/admin/feedback/conversations/{id}/messages?before=&limit=` | 对话消息 |
| POST | `/v1/admin/feedback/conversations/{id}/messages` | 回复 |
| GET | `/v1/admin/feedback/images/{id}` | 读用户发来的图片，返回 JPEG |
| POST | `/v1/admin/feedback/tickets/{id}/status` | 改状态 |
| GET | `/v1/admin/agents/overview?tz=&date=` | 机器、实例、待办、某天（默认今天）的汇总 |
| GET | `/v1/admin/agents/runs?flow=&instance=&status=&before=&limit=` | 运行列表，可按流程类型、实例、状态筛 |
| GET | `/v1/admin/agents/runs/{machineId}/{runId}` | 运行详情：步骤、问题与判断、时间线 |
| GET | `/v1/admin/agents/lessons` | 经验（含已作废的）与各机器生效中经验的上限 |
| POST | `/v1/admin/agents/commands` | 给 Mac 发指令（白名单：新建 / 修改 / 删除实例、立即运行、取消、改全局设置、处理待办、立即同步、作废 / 恢复经验） |
| GET | `/v1/admin/agents/commands/{id}` | 查指令结果 |

agent 代发公告用（单独的机器凭证，不是 Logto 登录，见下文「公告」）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/announcement-publisher?product=&limit=&before=` | 公告列表，只有总数 |
| POST | `/v1/announcement-publisher` | 代发：发给所有人，或试发给用户自己的账号（`isTrial`） |
| GET | `/v1/announcement-publisher/drafts?product=` | 公告草稿 |
| POST | `/v1/announcement-publisher/drafts/{id}` | 存公告草稿；用户改过的要带 `seenUpdatedAt`（看到的那一版的时间），对不上或已发布的返回 409 |
| POST | `/v1/announcement-publisher/media?product=` | 传公告的视频或静态图 |
| GET | `/v1/announcement-publisher/{id}` | 一条公告和它的总数 |
| POST | `/v1/announcement-publisher/{id}/stop` | 停用公告，管理员发的也能停 |

agentd 用（机器凭证，不是 Logto 登录）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/agents/check` | 每分钟问一次有没有待执行的指令（只读），也用来判断是否在线 |
| POST | `/v1/agents/sync` | 上传快照（含经验）、新事件、相关运行与指令结果；返回已收到的位置与待执行的指令 |

| 状态码 | code | 含义 |
| --- | --- | --- |
| 400 | `BAD_REQUEST` | 参数校验失败 |
| 400 | `IDENTITY_VERIFICATION_FAILED` | 注销前验证身份没通过，`details.reason`：`wrong_password`、`code_mismatch`、`code_invalid`、`email_unavailable`、`login_not_recent` |
| 401 | `UNAUTHORIZED` | token 缺失或无效，或账号已注销（注销名单里的用户） |
| 403 | `FORBIDDEN` | 不是管理员 |
| 403 | `ACCOUNT_DELETED` | 管理员对已注销的用户发起对话；发消息、传反馈图片、授权数据联动、换头像或改昵称与注销同时发生、注销先完成 |
| 403 | `ACCOUNT_VERIFICATION_REQUIRED` | 注销票据无效、已过期或不属于当前用户，App 回到验证身份这一步 |
| 403 | `DATA_LINK_NOT_GRANTED` | 取联动汇总时用户没授权（或已取消） |
| 404 | `NOT_FOUND` | 对话或反馈单不存在；反馈图片不存在、不是本人的或过了保存期 |
| 404 | `DATA_LINK_UNAVAILABLE` | 联动来源没打开：授权与取汇总都会返回，取消授权不会 |
| 409 | `MESSAGE_ID_CONFLICT` | 消息 ID 已被其他对话使用，换新 ID 重发 |
| 409 | `FEEDBACK_IMAGE_MISSING` | 发消息时带的图片没传成、传了超过一天被清理、不是本人的，或已经在别的消息里；重新上传后再发 |
| 409 | `FEEDBACK_IMAGE_ID_CONFLICT` | 图片 ID 已被别人或别的产品使用，换新 ID 重传 |
| 409 | `TICKET_NOT_LATEST` | 只能把最新一条反馈单改回待处理 |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体过大（反馈消息、超过 1 MiB 的反馈图片或头像） |
| 422 | `CONTENT_REJECTED` | 头像或昵称没通过内容审核，`details.field` 为 `avatar` 或 `name` |
| 426 | `APP_UPGRADE_REQUIRED` | `DELETE /v1/account` 没带 `X-Account-Deletion-Ticket`（旧版 App），提示更新 |
| 429 | `TOO_MANY_REQUESTS` | 发消息、传反馈图片（每分钟 20 次、每天 60 次）、注销前验证身份、取注销前汇总、换头像（每分钟 5 次、每天 30 次）或改昵称（每分钟 10 次、每天 50 次）超过限流，`details.rule` 为 `per_minute` 或 `per_day` |
| 502 | `ACCOUNT_DELETION_FAILED` | 注销的某一步失败，`details.step` 是下游服务名或 `logto`；App 直接重试 |
| 502 | `IDENTITY_VERIFICATION_UNAVAILABLE` | 注销前验证身份时调 Logto 失败（网络、超时、没预期的响应），可稍后重试 |
| 502 | `CONTENT_MODERATION_UNAVAILABLE` | 调阿里云内容审核失败（网络、超时、返回出错），可稍后重试 |
| 502 | `PROFILE_UPDATE_FAILED` | 换头像、改昵称时存文件或写 Logto 失败，可稍后重试 |
| 502 | `DATA_LINK_UPSTREAM_FAILED` | 向来源后端取汇总失败、超过 5 秒或响应不合契约 |
| 503 | `EXCHANGE_RATES_UNAVAILABLE` | hub 一张汇率表都还没取到（刚部署、Frankfurter 和备用来源都取不到），App 用本机缓存的汇率 |
| 409 | `ANNOUNCEMENT_TRIAL_REQUIRED` | 正式发公告前没有试发过，或试发后内容又改了 |
| 503 | `SERVICE_NOT_CONFIGURED` | 所需的配置缺失：注销缺 Logto M2M 凭证、下游服务列表，或用重新登录验证但 `LOGTO_APP_IDS` 为空；换头像缺头像存储；换头像、改昵称缺 Logto M2M 凭证。什么都没动 |

## 公告

管理端发布，App 打开时弹出来。类型有新功能、通知、祝福、礼物；祝福、通知和礼物可以带点数和会员。

- **谁能看到**：发给所有人，或点名发给最多 1000 人。没登录的人只看得到发给所有人的。同时有几条时按「通知、礼物、祝福、新功能」排，
  App 取第一条没看过的。
- **发布后不能改、不能删，只能停用**。同一最低版本只能有一条生效中的新功能。
- **统计**：登录用户按人记第一次看到的时刻和最后点了什么（`announcement_receipts`），没登录的只记总数。注销时按用户删。
- **礼物**：hub 判断能不能领，再调 yado_ai 的 `POST /internal/v1/users/{userId}/gifts` 入账（复用 `ACCOUNT_DELETION_SERVICES` 里 `yado-ai` 的地址
  和凭证），同一用户同一公告只入账一次。默认只给发布之前注册的账号，防止反复注册新账号来领。
  送的会员只有会员功能，不带每月点数，要送点数单独填；领的人正有订阅时天数先存着，订阅结束后接上，次数不限（规则在 yado_ai 的 `docs/ai-billing-design.md`「公告送的会员」）。
- **agent 代发**：用户让 Mac 上的 agent 发公告时用 `tools/announce`（用法见它的 README），凭证的 sha256 配在 `ANNOUNCEMENT_PUBLISHER_TOKENS`，
  发布人记成 `agent:<名字>`。看不到用户名单，不能点名发给别的用户；礼物最多 100 点、31 天会员，每台 24 小时最多给所有人发 3 条、其中带礼物的 1 条。
- **先试发**：正式发布（管理端和 agent 都一样）必须带 `trialId`：这台服务器上试发过的那条，类型、文字、视频、按钮、礼物要一模一样，
  否则返回 409 `ANNOUNCEMENT_TRIAL_REQUIRED`。试发（`isTrial`）最多发给 5 个账号，固定一天后结束，不看最低版本、
  也不管是不是老用户，打开 App 排在最前面弹。改名单、最低版本、结束时间不用重新试发。
- **草稿**：agent 或管理员写了还没发的，存在 `announcement_drafts`，管理端打开、改、选发给谁再发布（`/v1/admin/announcements/drafts`）。
  线上只存在美国 hub（管理端一定登录了美国），视频和图片每台各有一份地址。不存点名发送的名单。草稿 ID 就是公告 ID，同一份不会发出两条。
- **视频和静态图**：存进头像同一个桶的 `{环境}/announcements/{产品}/`，公开读；没配头像存储时返回 503，只能发不带视频的公告。

## 注销账号

所有芽豆 App 共用一个 Logto 账号，各 App 注销只调 hub 的 `/v1/account` 下的接口。完整流程分三步：

**注销前汇总**：`GET /v1/account/summary`，确认页用它显示各产品的数据量。hub 用 `ACCOUNT_DELETION_SERVICES` / `ACCOUNT_DELETION_TOKENS`
里同样的机器凭证，并行调各下游的只读接口 `GET {地址}/internal/v1/users/{userId}/summary`，每个下游 10 秒超时，总时长约 10 秒。
某个下游失败或超时只把那一项标为 `unavailable`，不影响注销；数量为 0 的项和没有任何项的服务已被去掉。
各下游返回的 key 固定：yado-ai 是 `points_balance`（剩余点数），yadoa-be 是 `synced_records`（同步的记录数），yadoi-be 是 `items`（物品件数）。
取汇总会并行转调各下游，所以按用户限流：每个用户每分钟最多 10 次、每天最多 200 次，超出返回 429；额度单独一份，不和验证身份共用（共用的话，打开确认页会占掉试密码的次数），写在 `middleware/rate-limit.ts`。

**验证身份**：拿着一个很久以前登录的 token 不能直接删账号，注销前必须先证明是本人，换一张 10 分钟有效的注销票据。
`POST /v1/account/verification` 的请求体三选一：
- `{"method":"password","password":"…"}`：hub 调 Logto Management API 校验密码；
- `{"method":"email_code","code":"123456"}`：先 `POST /v1/account/verification/email-code`，hub 用 Management API 把验证码发到 Logto 里的主邮箱，
  再让 Logto 校验；账号没有主邮箱（例如只用 Apple 登录）时返回 400 `email_unavailable`；
- `{"method":"id_token","idToken":"…"}`：App 重新登录（authorize 请求带 `max_age=0`）后把 ID token 交来，hub 验签并要求 `sub` 是当前用户、
  `aud` 在 `LOGTO_APP_IDS` 里、`auth_time` 在 5 分钟以内。

通过后返回 `{ticket, expiresAt}`，同一用户再次验证会让旧票据失效。票据只放内存（只存 sha256），和限流计数一样基于单实例部署，hub 重启后用户重新验证一次即可。
这两个验证接口每个用户每分钟最多 5 次、每天最多 30 次（共用额度），超出返回 429。密码、验证码、ID token 只转给 Logto 或本地验签，不落库、不写日志。

**注销**：`DELETE /v1/account` 必须带请求头 `X-Account-Deletion-Ticket`：不带返回 426 `APP_UPGRADE_REQUIRED`（旧版 App），票据无效、过期或不属于当前用户
返回 403 `ACCOUNT_VERIFICATION_REQUIRED`；注销成功后票据作废，失败时在有效期内可以拿同一张票据重试。只有开发态免鉴权（`AUTH_DEV_BYPASS`）跳过这项检查。
通过后 hub 按顺序做：

1. 把用户写进注销名单 `yado_hub.deleted_users`（永久保留）。之后这个用户的旧 token 访问 hub 的其他接口一律 401；
   `/v1/account` 下的注销相关接口用 `requireAuthIncludingDeleted`，所以中途失败后可以用同一个 token 重新验证并重试。
2. 删除 hub 自己的意见反馈（反馈单只留不含用户与正文的匿名统计）。
3. 物理删除这个用户在 `yado_hub.data_links` 里的全部数据联动授权记录。
4. 删除这个用户的公告记录：`yado_hub.announcement_receipts`（看过哪些公告、点了什么）和 `yado_hub.announcement_recipients`（点名发给他的名单）。
5. 删除这个用户在 `yado_hub.content_moderation_records` 里的内容审核记录。
6. 删除这个用户在对象存储里各产品文件夹下的全部头像（没配头像存储时跳过）；失败返回 502，`details.step` 为 `avatars`。
7. 按 `ACCOUNT_DELETION_SERVICES` 的顺序调各下游服务的内部接口 `DELETE {地址}/internal/v1/users/{userId}`，
   每个服务用 `ACCOUNT_DELETION_TOKENS` 里各自的机器凭证。下游各自删数据、写自己的注销名单，可重复调用。
8. 全部成功后，用 Logto Management API 删除 Logto 用户（404 算成功）。Logto 用户最后删：删了 App 就拿不到新 token，没法再重试。
9. 记下 `completed_at`。

任何一步失败（非 2xx、超时、网络错误）立即停下，返回 502 `ACCOUNT_DELETION_FAILED`，前面的步骤不回滚，App 重试时从头再走一遍。
`deleted_users` 里 `completed_at` 为空的行就是中途失败、用户还没重试成功的注销，可以据此排查：

```sql
SELECT user_id, deleted_at FROM yado_hub.deleted_users WHERE completed_at IS NULL ORDER BY deleted_at;
```

删头像整步最多 8 秒，每个下游 10 秒超时，Logto 换 token、删用户各 10 秒，最坏约 58 秒，低于 nginx 默认的 60 秒；加下游服务或产品时要一起核对。
发验证码最坏要等 Logto 的换 token、查用户、发码三次调用，约 30 秒，也低于 60 秒。

配置（见 `.env.example`）：

- `ACCOUNT_DELETION_SERVICES`：`服务名=容器内网地址`，逗号分隔，按调用顺序。线上与 dev 都是
  `yado-ai=http://yado-ai:7790,yadoa-be=http://yadoa-be:7789,yadoi-be=http://yadoi-be:7788`（compose 服务名，走容器内网，不经 nginx）。
- `ACCOUNT_DELETION_TOKENS`：`服务名:凭证`，每个服务一个、互不相同。生成与配对：
  ```bash
  TOKEN=$(openssl rand -hex 32)                        # 填进 hub 的 ACCOUNT_DELETION_TOKENS，例如 yado-ai:$TOKEN
  printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1   # 填进对方的 INTERNAL_MACHINE_TOKENS=yado-hub:<这串>
  ```
- `LOGTO_M2M_APP_ID`、`LOGTO_M2M_APP_SECRET`：Logto 机器对机器应用，分配带 Logto Management API「all」权限的角色；
  删除 Logto 用户、验证身份（校验密码、取主邮箱、发送与校验验证码）都用它。
- `LOGTO_APP_IDS`：芽豆各 App 在 Logto 的原生应用 ID，逗号分隔（dev：yadoA `7snnjg90shlsuamug4zez`、yadoI `v0fgtp0608q355dfkl5yd`；线上两台相同：yadoA `rgne9x102v0qrifpqakl6`、yadoI `7wwxdq9971l94vr67yw3g`）。新 App 接入账号时要加上，漏了那个 App 就注销不了。
  用重新登录验证身份时 ID token 的 `aud` 必须是其中之一；留空时这种方式返回 503，只用 Apple 登录的账号就无法注销。
- 发验证码走 Logto Management API 的 `/api/verification-codes`，要求 Logto 的邮件连接器配了 Generic 模板；上线时要发一次验证码确认能收到。
- 真实用户缺 Logto 凭证或一个下游都没配时注销返回 503，什么都不动；格式错误或服务与凭证对不上时服务启动失败。
  汇总接口没配下游时返回空列表，不报 503。
- 开发态免鉴权（`AUTH_DEV_BYPASS=true`）的假用户不删 Logto 用户，下游配了几个调几个，注销时也不检查票据（验证身份接口仍要调 Logto，假用户在 Logto 里不存在，会失败）。调过一次注销后，`AUTH_DEV_USER_ID`
  就在注销名单里，本地其他接口都会 401；要恢复执行 `DELETE FROM yado_hub.deleted_users WHERE user_id = '<AUTH_DEV_USER_ID>';`，或换一个用户 ID。

新的产品后端接入：在它那边实现 `DELETE /internal/v1/users/{userId}`（机器凭证鉴权、可重复调用，照 yadoA_be 的 `modules/internal`），
生成一对凭证，在 hub 的两个变量里各加一项，重启 hub。

## 头像与昵称

Logto 账户中心里头像、昵称对用户只读（各 Logto 的配置脚本设成 ReadOnly），App 只能经 hub 改，hub 用 M2M 凭证写进 Logto。

- **换头像**（`PUT /v1/profile/{product}/avatar`）：App 把处理好的 JPEG（≤1 MiB）交给 hub。hub 存进对象存储的
  `{AVATAR_ENV}/{产品}/{用户 ID}/{随机 uuid}.jpg` → 配了内容审核时，生成 5 分钟的临时下载地址交给阿里云内容安全
  （`ImageModeration`，服务 `profilePhotoCheck`）→ 通过后写进 Logto → 删掉这个用户各产品文件夹里的旧头像。
  没通过或中途失败时删掉刚存的文件。审核通过、写进 Logto 之前没人知道文件地址，所以没审过的图片不会被公开访问。
  同一用户的两次换头像在内存里排队，不会互相删掉对方的文件。
- **改昵称**（`PUT /v1/profile/{product}/name`）：去掉首尾空白，最长 128 个字符、不能有控制字符；空串或 null 表示清空（不审）。
  配了内容审核时非空昵称先审（`TextModerationPlus`，服务 `nickname_detection_pro`），通过后写进 Logto。
- **审核判定**：`RiskLevel` 为 `none`、`low` 通过；`high`、`medium` 和没见过的取值都不通过（没有人工复审）。
- **审核记录**：每审一次写一行 `yado_hub.content_moderation_records`（用户、产品、头像还是昵称、结论、风险等级、命中的风险类别、阿里云请求 ID），
  不存图片、昵称原文和命中的词；写入时删掉 180 天以前的行，注销时删掉这个用户的全部行。
- **哪台服务器审**：只有配了 `CONTENT_MODERATION_ACCESS_KEY_ID` / `_SECRET` 的服务器审，也就是广州（中国大陆要求平台审核用户的头像、昵称）；
  美国服务器不配，直接保存。没配时 hub 启动会打一条提示。
- **头像存储**：广州与 dev 用阿里云 OSS，共用广州的桶 `yado-avatars`（经 `https://avatar.yado1225.top` 公开读，CDN 回源私有桶），
  各用一个 RAM 用户，只能读写自己环境的文件夹；美国服务器用腾讯云 COS 硅谷的桶（`AVATAR_STORAGE=tencent-cos`，和服务器同一家），
  桶私有、只对 `prod/` 开匿名读，经桶的默认域名公开读。两家都不用 SDK，签名按各自官方文档自己实现，并用官方 SDK 的测试向量核对过。
  文件带 `Cache-Control: public, max-age=86400`（1 天）：删掉的头像在 CDN 缓存里还能按旧地址打开，缓存时间就是删了之后还能看到的最长时间，
  所以不按「新文件名、内容不变」缓存一年。CDN 控制台的缓存规则不能把头像的缓存时间设得比这更长。
- **注销**：删内容审核记录与这个用户在各产品文件夹里的全部头像，见「注销账号」。

## 数据联动

用户在芽豆账本里主动授权后，hub 用机器凭证向芽豆有物的后端（yadoi-be）要这个用户的物品购入价汇总，芽豆账本在账户页显示「物品估值」。
hub 只存授权记录（`yado_hub.data_links`：用户、来源 `yadoi`、使用方 `yadoa`、范围 `item_value_summary`、授权与取消时刻），
不存任何汇总数；每次取汇总都现向来源后端要。接口路径用 `{source}/{target}`，不是 `{product}`，路径参数不在 `yadoi` / `yadoa` 里返回 400。

- `GET /v1/links` 只列 `DATA_LINK_SOURCES` 里打开的来源；`PUT` 授权，撤销后再授权会清掉取消标记并更新授权时刻；`DELETE` 取消授权，来源有没有打开都可以调。
- `GET /v1/links/yadoi/yadoa/item-value-summary`：来源没开返回 404，没授权返回 403；已授权就带 yadoi-be 的机器凭证调
  `GET {地址}/internal/v1/users/{userId}/item-value-summary`，5 秒超时，失败、超时或响应不合契约都返回 502，成功时原样返回汇总数并加 `fetchedAt`。
- 四个接口都要 Logto 登录并按用户限流（每分钟 60 次、每天 3000 次，写在 `middleware/rate-limit.ts`）。
- 配置：`DATA_LINK_SOURCES`（见 `.env.example`），逗号分隔，目前只认 `yadoi`，默认空即不开任何联动。来源后端的地址与凭证复用
  `ACCOUNT_DELETION_SERVICES` / `ACCOUNT_DELETION_TOKENS` 里的 `yadoi-be`；打开 `yadoi` 却找不到 `yadoi-be`、或写了不认识 / 重复的来源，服务启动失败。
  dev 配 `yadoi`，线上等芽豆有物上架那天再配。
- `DATA_LINK_USERS`：能用联动的 Logto 用户 ID，逗号分隔，留空即所有用户。填了之后名单外的用户看到的和没开联动一样（列表为空、授权和取汇总返回 404），
  取消授权不受限。用于正式打开前先给自己的 TestFlight 账号单独开。
- 日志只记事件、用户 ID 与来源，不记金额；取汇总失败时记 `data_link_upstream_failed`（服务名、用户 ID、状态码或错误名，不含地址和凭证）。

## 汇率

芽豆账本记外币账时用的汇率。数据来自 Frankfurter v2（`GET https://api.frankfurter.dev/v2/rates?base=USD`），免费、可商用、不要求署名；
不要换成 open.er-api.com（条款禁止转发）或 fawazahmed0。

- `GET /v1/exchange-rates/latest`：不用登录，返回 `{ date, base: "USD", rates, updatedAt }`。`rates` 是「1 USD = 多少该货币」的十进制字符串，
  含 `"USD": "1"`，只有 ISO 4217 法币（Node `Intl.supportedValuesOf('currency')` 认得的三字母代码，去掉 XAU、XAG、XPT、XPD、XDR 等非法币；
  XOF、XAF、XPF、XCD 这类保留），不含加密货币。`date` 是数据日期（各汇率日期里最新的），`updatedAt` 是 hub 取到这张表的时刻。
  一张表都没取到时返回 503 `EXCHANGE_RATES_UNAVAILABLE`。
- 定时刷新在进程内：启动 15 秒后检查一次，之后每 6 小时检查一次，最近一次取到超过 12 小时才重新取。失败只记日志
  （`exchange_rates_source_failed`、`exchange_rates_refresh_failed`），失败后约 10 分钟重试，不影响服务。多实例时各自去取，结果写到同一行。
- 校验：逐行校验、坏行跳过；整表少于 100 种货币，或缺 EUR、CNY、JPY、GBP、TWD、HKD 任何一种，整表不收。
- 存储：`yado_hub.exchange_rate_snapshots`，每个（基准货币, 数据日期）一行并保留历史，同一天再取到时覆盖。
- 备用来源 `EXCHANGE_RATES_MIRROR_URL`：另一台 hub 的 `/v1/exchange-rates/latest` 完整地址，只在取 Frankfurter 失败时用。
  给连不上境外站点的广州服务器配美国 hub 的地址；美国服务器不配。
- 应用层没有按 IP 的限流（现有限流都按用户），靠 nginx 按 IP 的 `limit_req zone=yado_api`（每 IP 每秒 20 次）与 hub 的内存缓存（10 分钟）兜底。

## 常用脚本

| 命令 | 说明 |
| --- | --- |
| `pnpm run dev` | 开发模式（热重载） |
| `pnpm run typecheck` | 类型检查 |
| `pnpm run build` | 编译到 `dist/` |
| `pnpm start` | 运行编译产物 |
| `pnpm run db:generate` | 表结构变更后生成迁移文件 |
| `pnpm run db:migrate` | 执行迁移（本地与生产统一走这条） |
| `pnpm run db:studio` | 打开 Drizzle Studio |

## 首次上线（一次性）

hub 部署在两台服务器上，都与其他服务共用（见 `yadoServer/服务器重建手册.md`）。相关文件都在 `deploy/` 下。

| 服务器 | IP | 域名 |
| --- | --- | --- |
| 美国（腾讯云） | `43.153.106.134` | `hub-api.yado1225.top` |
| 广州（阿里云，大陆） | `8.163.21.152` | `cn-hub-api.yado1225.top` |

两台的 Postgres、Logto、`.env` 各自独立，用户数据互不共享；下面第 4–9 步（建角色、迁移、`.env`、compose、
部署脚本和 `authorized_keys`、nginx）**每台都要做一遍**。部署公钥两台装同一把，私钥仍只有一个 Secret
`DEPLOY_SSH_KEY`。广州的 nginx 用 `deploy/nginx/cn-hub-api.yado1225.top.conf`（见第 9 步），广州 `.env` 的
`LOGTO_ISSUER` 指向 cn-accounts。
**两台的数据库角色与迁移（第 4、5 步）都必须在合并到 `main` 之前完成**，否则自动部署后对应那台的容器会起不来。

| 项目 | 值 |
| --- | --- |
| 域名 | 美国 `hub-api.yado1225.top`，广州 `cn-hub-api.yado1225.top`（泛域名证书已覆盖） |
| 容器端口 | 7791（不暴露公网，仅经 nginx 反代） |
| 镜像 | `ghcr.io/yadowo/yado_hub` |
| Logto audience | `https://api.yado1225.top/hub` |

1. **GitHub**：创建仓库 `YadOwO/yado_hub` 并推送。首次构建后到 GHCR 把 `yado_hub` 包设为
   public，或在服务器上 `docker login ghcr.io`，否则服务器拉不到镜像。
2. **DNS**：添加 A 记录 `hub-api` → `43.153.106.134`，`cn-hub-api` → `8.163.21.152`。
3. **Logto**：Console → API resources 新建资源，标识符填 `https://api.yado1225.top/hub`
   （创建后不可修改）。App 登录时要一并申请该 resource。
4. **建角色与 schema**：把 `deploy/postgres-init.sql` 中的 `<密码>` 换成新生成的强密码，在服务器上执行
   `docker exec -i yado-postgres-1 psql -U postgres -d yado < postgres-init.sql`。
5. **迁移**：按下文「数据库迁移」执行。
6. **环境变量**：按 `deploy/env.production.example` 写入 `/opt/yado/yado-hub/.env`，属主 `yado`，
   填入 `DATABASE_URL` 与 `ADMIN_USER_IDS`（自己的 Logto 用户 ID）。
7. **compose**：把 `deploy/docker-compose.service.yml` 的服务片段追加到
   `/opt/yado/docker-compose.yml` 的 `services` 下。
8. **部署脚本与 CI 密钥**：
   ```bash
   # 本机生成一把新的部署密钥，不要复用其他服务的
   ssh-keygen -t ed25519 -f ~/.ssh/yado_hub_ci_deploy -C github-actions-yado-hub-deploy -N ''
   ```
   服务器上安装 `deploy/scripts/deploy-yado-hub.sh` 到 `/opt/yado/scripts/`（`yado:yado`，755），
   并在 `/home/yado/.ssh/authorized_keys` 追加：
   ```
   command="/opt/yado/scripts/deploy-yado-hub.sh",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty <公钥内容>
   ```
   私钥内容填入 GitHub 仓库 Secret `DEPLOY_SSH_KEY`。
9. **nginx**：美国放 `deploy/nginx/hub-api.yado1225.top.conf`，广州放 `deploy/nginx/cn-hub-api.yado1225.top.conf`（两份只差 `server_name`，改动时一起改；
   限流区定义在 yado_ai 的 `deploy/nginx/00-rate-limit.conf`），放到 `/opt/yado/nginx/conf.d/`，
   `docker exec yado-nginx-1 nginx -t && docker exec yado-nginx-1 nginx -s reload`。
10. **上线**：合并到 `main` 触发 Actions，或手动 workflow_dispatch。验证：
    ```bash
    curl -s https://hub-api.yado1225.top/health                 # {"status":"ok","db":"up",...}
    curl -s https://hub-api.yado1225.top/v1/feedback/yadoa/unread   # 401
    curl -s https://cn-hub-api.yado1225.top/health                 # {"status":"ok","db":"up",...}
    curl -s https://cn-hub-api.yado1225.top/v1/feedback/yadoa/unread   # 401
    ```
11. **备份**：`/opt/yado/yado-hub/.env` 含数据库密码，记得存进密码管理器。
    `backup-db.sh` 的 `pg_dumpall` 已覆盖 `yado_hub` schema。

## 数据库迁移

两台服务器（美国、广州）的数据库各自独立，有新迁移时两台都要在合并到 `main` 之前执行，否则对应那台部署会失败。

迁移不进流水线，有新迁移时先手工执行，再合并发布。Postgres 不暴露公网，经 SSH 隧道在本机执行。

`yado_hub` 角色平时没有库级 CREATE 权限（被攻破时不能在共享库里建 schema），而 drizzle 迁移会执行
`CREATE SCHEMA IF NOT EXISTS`，所以迁移前临时授予、迁移后立即收回：

```bash
(
  set -euo pipefail
  SERVER=root@8.163.21.152  # 广州；美国禁止 root 登录，换成重建手册里有 docker 权限的登录账号
  PSQL="docker exec -i yado-postgres-1 psql -U postgres -d yado -c"
  tunnel_pid=
  cleanup() {
    if [ -n "$tunnel_pid" ]; then
      kill "$tunnel_pid" 2>/dev/null || true
    fi
    ssh "$SERVER" "$PSQL 'REVOKE CREATE ON DATABASE yado FROM yado_hub'" || true
  }
  trap cleanup EXIT
  ssh "$SERVER" "$PSQL 'GRANT CREATE ON DATABASE yado TO yado_hub'"
  PG_IP=$(ssh "$SERVER" "docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' yado-postgres-1")
  ssh -N -o ExitOnForwardFailure=yes -L 15432:"$PG_IP":5432 "$SERVER" &
  tunnel_pid=$!
  # 等隧道建立；端口被占用时 ssh 会直接退出，这里随之报错
  sleep 3
  kill -0 "$tunnel_pid"
  DATABASE_URL=postgres://yado_hub:<密码>@localhost:15432/yado pnpm run db:migrate
)
```

## 日常发布

在 `dev` 开发，合并到 `main` 后 GitHub Actions 自动构建 amd64 镜像、推送 GHCR，
并经 SSH forced command 先触发美国服务器的部署脚本（pull + up -d + 等待健康检查），成功后再触发广州服务器的；
美国失败时广州不部署，Bark 通知会写明是哪台失败。
部署结果的 Bark 通知与 yado_ai 相同，需要时在仓库 Secret 配置 `BARK_DEVICE_KEY`，未配置时跳过。

## 接入一台跑 agentd 的 Mac

1. 在 Mac 上运行 `agentctl hub setup https://hub-api.yado1225.top`，它生成凭证（只存在 Mac 的
   `~/.yado-agents/hub.json`）并打印一行 `AGENT_MACHINE_TOKENS=<机器 ID>:<sha256>`。
2. 把这一行加进服务器 `/opt/yado/yado-hub/.env`（多台机器用逗号接在后面），重启 hub。
3. 一分钟内管理端「Agent」页能看到这台机器在线。换凭证用 `agentctl hub setup ... --rotate`，再替换 `.env` 里的那一行。

## 已知限制

- 限流计数在进程内存中，重启清零；只适用于单实例部署，扩成多实例时需改用 Redis。
- 管理员名单、agent 机器凭证、注销要调的下游服务与凭证在环境变量中，修改后需重启容器。
- 页面发给 Mac 的指令要等它下次来问（每分钟一次）才执行；Mac 离线时指令 10 分钟后作废。
- 页面上的实例、待办是 Mac 最近一次上传时的状态：Mac 有新事件时一分钟内上传，否则一小时一次；页面上的「立即同步」让它马上传。
- 「是否在线」看 Mac 最近一次来问的时间，只记在内存里；hub 重启后最多一分钟显示离线。
