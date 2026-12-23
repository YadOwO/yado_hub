# 下次发布要做的事

<!-- 上线时要额外做的事（加环境变量、改 nginx、执行 SQL）一条一行写在这里，发布后会挪进 deploy/releases/ -->

- 环境变量（美国、广州两台的 `/opt/yado/yado-hub/.env` 都要改，部署新镜像之前做，容器重建后生效）：`LOGTO_APP_IDS` 加上芽豆有物的线上应用 ID `7wwxdq9971l94vr67yw3g`，保留原有的值，用逗号隔开，两台的值一样，即 `LOGTO_APP_IDS=rgne9x102v0qrifpqakl6,7wwxdq9971l94vr67yw3g`；没有这一行就新增。芽豆有物注销账号只用「重新登录」验证身份，不加的话验证一直不通过、注销不了。做完后核对两台新容器里 `printenv LOGTO_APP_IDS` 有这两个 ID、hub 健康（这两个是公开的应用 ID，不是密钥，可以打印）
- 环境变量（dev，mini 的 `~/yado-dev/compose.yaml` 的 yado-hub）：`LOGTO_APP_IDS` 加上芽豆有物的 dev 应用 ID `v0fgtp0608q355dfkl5yd`，保留原有的值，用逗号隔开，即 `7snnjg90shlsuamug4zez,v0fgtp0608q355dfkl5yd`，改完重建 yado-hub 容器；已经有这两个 ID 就跳过。不加的话 dev 上用芽豆有物测注销时，「重新登录」验证一直不通过
