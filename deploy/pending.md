# 下次发布要做的事

<!-- 上线时要额外做的事（加环境变量、改 nginx、执行 SQL）一条一行写在这里，发布后会挪进 deploy/releases/ -->

- 汇率（feat/multi-currency）：两台服务器都要在新镜像上线前执行迁移 `drizzle/0007_exchange_rates.sql`（新建 `yado_hub.exchange_rate_snapshots`，只加表，旧镜像不受影响）。
- 汇率：只在广州（cn）服务器的 `/opt/yado/yado-hub/.env` 加 `EXCHANGE_RATES_MIRROR_URL=https://hub-api.yado1225.top/v1/exchange-rates/latest`；美国服务器不加。
- 汇率：在广州服务器上先测能不能直连 Frankfurter：`curl -sS -m 15 -o /dev/null -w '%{http_code} %{time_total}\n' 'https://api.frankfurter.dev/v2/rates?base=USD'`，结果写进发布记录（连不上也没关系，会走上面的备用来源）。
- 汇率：确认两台 nginx 把 `/v1/exchange-rates/` 公开转给 hub（现在的 `location /` 已全部转发，不需要改）；上线约 15 秒后 `curl -sS https://hub-api.yado1225.top/v1/exchange-rates/latest` 与 `https://cn-hub-api.yado1225.top/v1/exchange-rates/latest` 都应是 200，日志里有 `exchange_rates_refreshed`（广州应先上线美国、等美国取到再看广州；广州若先于美国取，备用来源会 503，约 10 分钟后自动重试，或重启 hub 立即重试）。
