# 意见反馈设计

> yado_hub 的第一个功能。芽豆各产品共用，对话形式，必须登录。

## 结论

- 用户端：每个用户在每个产品下只有一个对话，和微信客服一样一直往下聊。
- 管理端：对话在后台按轮自动拆成多条「反馈单」，每条各有「待处理 / 已处理」状态；管理员在网页版统一管理端（[yado_console](../../yado_console)）查看全部产品的反馈单。
- 提醒管理员：有新反馈时推到手机（Bark，2026-12-26 加），见下文「提醒管理员」。
- 新服务 yado_hub：技术栈、目录结构、鉴权方式与 yado_ai 一致；Postgres 同一实例，独占 `yado_hub` schema。

## 部署信息

| 项 | 值 |
| --- | --- |
| 目录 | `yado/yado_hub` |
| 端口 | 7791（yadoI_be 7788、yadoA_be 7789、yado_ai 7790） |
| 域名 | `hub-api.yado1225.top` |
| Logto resource | `https://api.yado1225.top/hub` |
| 数据库 schema | `yado_hub` |

App 登录时要多申请这个 resource。App 未上线，不处理已登录设备的重新登录。

## 第一版范围

做：

1. yado_hub 后端：对话、反馈单、消息、用户未读，下方 10 个接口。
2. yadoA 用户端：「我的」入口与未读数、聊天页（纯文字）。
3. 管理端：放在统一管理端 yado_console（网页），不做在 App 里。反馈单列表（待处理 / 已处理 / 全部，按产品筛选）、详情（回复、改状态）。

不做：图片（2026-12-24 已加，见下文「图片」）、任何推送、服务端自动回复、处理记录日志、标签分类、展示用户昵称。

## 反馈单规则

- 用户第一次发消息时创建对话和第一条反馈单，状态为「待处理」。
- 管理员主动发起对话（2027-01 加）：打开时只建对话，发了第一条消息才开单，这一单直接算「已处理」；用户回复后按下一条规则新开一单「待处理」，照常提醒。只打开不发，用户看不到任何变化。
- 用户发消息：最新一条反馈单是「待处理」就归入它；是「已处理」就新开一条「待处理」的反馈单。
- 管理员回复：归入最新一条反馈单，不改变状态（回复「收到，会修」时问题还没解决）。
- 管理员可把反馈单标记为「已处理」，也可以把最新一条改回「待处理」；旧的反馈单不能改回，避免同一对话出现两条待处理。
- 同一对话同一时刻最多一条「待处理」，由数据库部分唯一索引兜底。

## 表

`feedback_conversations`：(product, user_id) 唯一。

| 字段 | 说明 |
| --- | --- |
| id | uuid |
| product | 产品代号：`yadoa` / `yadoi` |
| user_id | Logto 用户 ID |
| user_read_seq | 用户已读到的消息序号；比它大的管理员消息算未读 |
| created_at | |

`feedback_tickets`：反馈单。

| 字段 | 说明 |
| --- | --- |
| id | uuid |
| conversation_id | |
| status | `pending` / `resolved` |
| created_at | 开单时间，即这一轮第一条消息的时间 |
| resolved_at | 最近一次标记已处理的时间，待处理时为空 |
| last_message_seq | 本单最新一条消息的序号，列表按它倒序，也作分页游标 |
| last_message_at | 本单最新一条消息的时间 |

`feedback_messages`：

| 字段 | 说明 |
| --- | --- |
| seq | 自增序号，排序与分页游标 |
| id | uuid，客户端生成，重发时幂等 |
| conversation_id / ticket_id | |
| sender | `user` / `admin` |
| content | 纯文本，最多 1000 字；只发图片时是空串 |
| client_info | jsonb，只有用户消息带：App 版本、系统版本、机型、语言 |
| created_at | 服务端时间 |
| read_at | 用户第一次读到这条管理员消息的时间（2027-01 加）；更早读过的为空，读没读过看 `user_read_seq` |

`feedback_images`：反馈图片，见下文「图片」。

| 字段 | 说明 |
| --- | --- |
| id | uuid，客户端生成，重传时幂等 |
| product / user_id | 谁在哪个产品里传的 |
| message_id | 所属消息；传了还没发出去时为空 |
| position | 在消息里的顺序 |
| width / height | 像素尺寸，界面先占好位置 |
| data | JPEG 字节；过了保存期清空 |
| created_at | |

## 已读

- App 打开反馈页、加载出新的管理员消息后上报已读（`POST /read`），只看到角标没点进去仍算未读。
- 管理端每条管理员消息下面显示「未读」或「已读 时间」，时间从 2027-01 开始记。

## 提醒管理员

- 配了 `BARK_DEVICE_KEY` 才推；两台服务器各推各的，点推送打开 `FEEDBACK_NOTIFY_URL`（对应服务器的反馈页）。
- 新开一单，或管理员回复后用户又说话时推一次；用户连着发几条只推第一条，重发不推。
- 推送要经过 Bark 的服务器，所以只写「芽豆账本有新反馈」，不带用户和正文。
- 消息存好之后才推，不等结果；推送失败只记日志，不重试，反馈照样在管理端里。

## 图片

2026-12-24 加，2026-12-28 起管理员回复也能带图片；视频和其他文件不做。

- **存数据库，不放对象存储**：截图里常有余额和流水，而头像那个桶是公开读的（广州整个桶挂在 CDN 后面，美国 `prod/` 允许匿名读）。存库就没有图片地址，读图要登录，注销时和文字在同一个事务里删。
- **先传图、再发消息**：App 逐张 `PUT`，都成功后发消息时带 `imageIds`。图片和消息的 ID 都由客户端生成，断网重试不会重复。
- **大小**：App 先压缩（见 yadoA `FeedbackImageProcessor`），服务端单张最多 1 MiB、每条最多 4 张；每人每分钟最多传 20 张、每天 60 张。
- **只收 JPEG**：App 和管理端都重新编码过，不带拍摄地点等信息。
- **管理员的图片**：管理端先 `POST` 传图、再带 `imageIds` 回复，归属写对话的用户，所以用户读图、180 天清理、注销删除都和用户自己发的一样。yadoA 1.8 起能看到。
- **清理**：每 6 小时一次。传了超过一天没发出去的删掉；存满 180 天的只清空字节、留下行，界面显示「图片已过期」。180 天写在隐私政策里，改的话要一起改。
- **旧版 App**：不认识图片。只发图片的消息，`content` 返回「[图片]」、`hasText` 是 `false`，新版据此不显示这句占位。

## 接口

用户端：挂 `requireAuth`，`{product}` 只接受已登记的产品代号。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/feedback/{product}/messages?before=&limit=` | 分页拉消息，新的在前 |
| POST | `/v1/feedback/{product}/messages` | 发消息：`id`、`content`、`clientInfo`、`imageIds` |
| PUT | `/v1/feedback/{product}/images/{id}` | 传一张图片 |
| GET | `/v1/feedback/{product}/images/{id}` | 读自己发的图片 |
| POST | `/v1/feedback/{product}/read` | 标记已读到 `seq` |
| GET | `/v1/feedback/{product}/unread` | 未读条数，给红点用 |

管理端：挂 `requireAuth` + `requireAdmin`（`/v1/admin/status` 只挂 `requireAuth`），管理员 Logto 用户 ID 配在环境变量 `ADMIN_USER_IDS`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/admin/status` | `isAdmin` 与待处理反馈单数；非管理员返回 `isAdmin: false` |
| GET | `/v1/admin/feedback/tickets?status=&product=&before=&limit=` | 反馈单列表：产品、用户 ID、状态、最后一条消息摘要 |
| POST | `/v1/admin/feedback/conversations` | 主动发起对话：`product`、`userId`，已有就返回已有的；用户 ID 要先核对过存在 |
| GET | `/v1/admin/feedback/conversations/{id}` | 对话信息、用户读到哪条（`userReadSeq`）与它的全部反馈单，详情页画分隔线用 |
| GET | `/v1/admin/feedback/conversations/{id}/messages?before=&limit=` | 拉消息，带 `ticketId` 与用户的 `clientInfo` |
| POST | `/v1/admin/feedback/conversations/{id}/messages` | 回复：`id`、`content`、`imageIds`，归入最新反馈单 |
| POST | `/v1/admin/feedback/conversations/{id}/images/{imageId}` | 传一张回复用的图片 |
| GET | `/v1/admin/feedback/images/{id}` | 读图片，用户和管理员发的都行 |
| POST | `/v1/admin/feedback/tickets/{id}/status` | 改状态：`pending` / `resolved` |

限流：用户发消息每分钟 10 条、每天 100 条；传图片每分钟 20 张、每天 60 张，和发消息各用一份额度；其余接口与管理端不限。

## yadoA 客户端

用户端：

- 入口：「我的」根页面新开一张卡片放「意见反馈」，有未读时行尾显示未读数，「我的」Tab 显示角标。未登录点击先弹登录页。
- 未读数在 App 启动、回到前台、进入「我的」时拉取。
- 聊天页：顶部一条本地化欢迎语（只在客户端，不存库）；消息气泡、时间分隔；底部输入框；发送失败可重发；看到最新消息即标记已读；打开期间每 15 秒拉一次新消息。

App 内不做管理端，管理员在统一管理端 yado_console 处理反馈，页面设计见该仓库的 `docs/console-design.md`。

## 以后

- APNs 推送用户。
- 账号注销时删除该用户的对话。
- 管理端显示用户昵称：经 Logto Management API 查询。
- 处理记录日志、标签分类。
