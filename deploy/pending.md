# 下次发布要做的事

<!-- 上线时要额外做的事（加环境变量、改 nginx、执行 SQL）一条一行写在这里，发布后会挪进 deploy/releases/ -->

- agent 代发公告：两台的 `/opt/yado/yado-hub/.env` 各加一行 `ANNOUNCEMENT_PUBLISHER_TOKENS=claude-mac:<sha256>`（只是哈希，不是秘密；两台不同），
  用 `node tools/announce/announce.mjs setup cn`、`setup us` 在用户的 Mac 上打印，随这次部署重建容器生效。
  发完用 `node tools/announce/announce.mjs list --to cn,us` 确认两台都返回列表。先发 yado_hub 再发 yado_console（列表上的「Agent 发的」）
