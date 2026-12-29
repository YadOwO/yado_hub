# 代发公告

给用户的 agent 用的命令行：用户在对话里说一句，agent 写好内容、给用户看过、用户点头后发到广州和美国。
只用 Node 自带的能力，不用装依赖。

```bash
node tools/announce/announce.mjs check 草稿.json --to cn,us                    # 显示内容和确认码，不发送
node tools/announce/announce.mjs draft 草稿.json --to cn,us                    # 存成管理端的草稿，由用户改、选人、发布
node tools/announce/announce.mjs trial 草稿.json --to cn,us                    # 试发，只有用户自己收得到，一天后结束
node tools/announce/announce.mjs publish 草稿.json --to cn,us --code <确认码>  # 发给所有人
node tools/announce/announce.mjs list --to cn,us                               # 最近的公告和总数
node tools/announce/announce.mjs stop <公告 ID> --to cn,us                     # 停用，不能恢复
```

**正式发布前必须先试发**，服务器会查：没试发过、试发后又改了内容（文字、视频、按钮、礼物），都会拒绝。
试发的结果记在草稿文件的 `trials` 里，不要手改。改结束时间、最低版本不用重新试发。

确认码由内容、视频图片和发到哪几台算出来，改过任何一处都要重新 `check`、重新给用户看。
有一台没成功时，用同一份草稿原样重跑 `publish`：已经发成功的那台返回原来那条，不会多发。

`draft` 存进管理端「公告」页最上面的「草稿」，用户点开就是填好的「写公告」，可以改、可以指定用户，发布后草稿自动消失。
草稿不受下面代发的上限限制，因为最后是用户自己发。已经发布的不能再存。
用户改过、或在管理端试发过的草稿，第一次存会被挡下，并打印现在的内容：把用户改的地方抄进草稿文件，再按提示加 `--seen <时间>` 存一次。
视频打印的是地址，要先下载下来，在 `media` 里写本地路径，不然用户换的视频会被盖掉。
存过以后内容变了，要重新试发。
`drafts` 看还没发的草稿。

## 草稿文件

```json
{
  "type": "greeting",
  "texts": {
    "zh-Hans": { "title": "新年快乐", "body": "谢谢你和芽豆一起记账。" },
    "zh-Hant": { "title": "新年快樂", "body": "謝謝你和芽豆一起記帳。" },
    "en": { "title": "Happy New Year", "body": "Thank you for keeping your books with Yado." }
  },
  "endsAt": "2027-01-04T00:00:00+08:00",
  "gift": { "points": 60, "membershipDays": 7 }
}
```

- `type`：`feature` 新功能（要写 `minVersion`，不能带礼物）、`notice` 通知（每种语言都要有正文）、`greeting` 祝福、`gift` 礼物。
- `endsAt` 要带时区；不写就一直有效，直到停用。
- `action`：`{ "kind": "page", "page": "budget" }` 或 `{ "kind": "web", "url": "https://…" }`；带礼物时不能写。能去的页面见 yado_console `announcements/api.ts` 的 `APP_PAGES`。
- `media`：`{ "zh-Hans": { "light": { "video": "a.mp4", "image": "a.png" }, "dark": { … } } }`，路径相对草稿；视频最大 2 MB，图片最大 500 KB。
- `gift.allowsNewAccounts`：不写是 `false`；`true` 表示发布之后注册的账号也能领，只能用在存草稿、由用户在管理端发布时，agent 自己 `trial`、`publish` 会被拒绝。
- `id` 不用写，第一次运行时自动补进草稿。

## 限制（由服务器执行）

- 只能发给所有人，或试发给用户自己（服务器 `.env` 的 `ANNOUNCEMENT_TRIAL_USER_IDS`，没配时是管理员）；不能点名发给别的用户，也看不到用户名单。
- 礼物最多 100 点、31 天会员，要写结束时间（最长 31 天），只给发布之前注册的账号。
- 每台服务器 24 小时最多给所有人发 3 条，其中带礼物的 1 条；停用了也不退额度。超过的请用户在管理端发。

## 凭证

`setup <dev|cn|us>` 生成凭证，存在这台 Mac 的 `~/Library/Application Support/yado/keys/yado-hub/announce.json`（权限 600），
打印一行 `ANNOUNCEMENT_PUBLISHER_TOKENS=claude-mac:<sha256>`，写进那台 hub 的 `.env` 后重建容器生效。
已经有凭证时只重新打印这一行。

作废：删掉服务器 `.env` 里的那一项并重建容器。换新的：再删掉 `announce.json` 里的那一项，重新 `setup`。

## 手机上什么时候弹

打开 App 或从后台切回来约 2 秒后弹，一次最多一条。App 每 10 分钟才取一次公告，刚取过就要等，或者划掉重开。
