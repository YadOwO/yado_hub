# 下次发布要做的事

<!-- 上线时要额外做的事（加环境变量、改 nginx、执行 SQL）一条一行写在这里，发布后会挪进 deploy/releases/ -->

- 先发 yado_ai（带 `gift_claims` 迁移和内部发礼物接口），再发 hub，否则领礼物会失败；两台服务器都要发
- 执行迁移 0009_announcements（新建 announcements、announcement_recipients、announcement_receipts 三张表，不改旧表），先备份
- 发完传一个小图片试 `POST /v1/admin/announcements/media`，确认返回的地址能公开打开（美国是 COS，广州是 OSS + CDN）
- 执行迁移 0010_feedback_images（新建 feedback_images 一张表，不改旧表），两台服务器都要，先备份；要在新版 hub 启动前执行，否则拉反馈消息会报错
- 反馈图片：先发 hub（两台都要）和 yado_run 的隐私政策，再发管理端和带图片的 App；nginx 不用改（已是 `client_max_body_size 3m`）
- 新反馈提醒：两台服务器的 hub `.env` 都加 `BARK_DEVICE_KEY`（同一个，取自 Mac 上的 `~/.yado-agents/bark.json`，不要打印）和 `FEEDBACK_NOTIFY_URL`（美国 `https://console.yado1225.top/feedback?server=us`，广州 `https://console.yado1225.top/feedback?server=cn`）；发布后在两台的 hub 容器里各确认一次能连上 `https://api.day.app/ping`
