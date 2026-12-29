# 下次发布要做的事

<!-- 上线时要额外做的事（加环境变量、改 nginx、执行 SQL）一条一行写在这里，发布后会挪进 deploy/releases/ -->

- agent 代发公告：两台的 `/opt/yado/yado-hub/.env` 各加一行（只是哈希，不是秘密；两台不同），随这次部署重建容器生效：
  - 广州：`ANNOUNCEMENT_PUBLISHER_TOKENS=claude-mac:f11251b43ad42922860e736aa322f5ddb1fd91d331c84fd8bb99541d833b6aca`
  - 美国：`ANNOUNCEMENT_PUBLISHER_TOKENS=claude-mac:00f71840d0789b1c742374bfb1ee9243f88cb9fd12050f0d586d7e87497d7696`
  - 两台都再加一行 `ANNOUNCEMENT_TRIAL_USER_IDS=o9h9d20o0hgt`（用户手机上登录的 yado 账号，两台 ID 相同，和 `DATA_LINK_USERS` 是同一个），试发公告只发给它
  - 发完在用户的 Mac 上运行 `node tools/announce/announce.mjs list --to cn,us`（只读），两台都打 ✓ 才算好。不要用它发测试公告，线上会弹给真实用户
  - 先发 yado_hub，再发 yado_console（公告列表上的「Agent 发的」）
- 执行迁移 0011_announcement_drafts（新建 announcement_drafts 一张表）和 0012_announcement_trial（announcements 加一列 is_trial，默认 false，旧公告不受影响），两台都要，先备份；要在新版 hub 启动前执行。先发 yado_hub 再发 yado_console，否则公告页的草稿会报错
- 新版 hub 上线后、yado_console 上线前，旧管理端发公告会被拒（要先试发），两个要紧接着发
