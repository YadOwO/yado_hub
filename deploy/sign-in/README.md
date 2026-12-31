# 芽豆统一登录页

各产品登录时打开的自写登录页（用户名密码、Apple 登录、注册），美国 `accounts.yado1225.top`、广州 `cn-accounts.yado1225.top` 用同一份。
2026-12-31 从线上取回收进仓库，之前只有服务器上有。

- 由 nginx 直接提供静态文件：`index.html` 是 `/sign-in`，其他文件在 `/_yado/sign-in/` 下。文件在服务器的 `/opt/yado/nginx/html` 里，具体位置以 nginx 配置为准。
- 发布 yado_hub 不会自动更新它：改了以后在 `deploy/pending.md` 写一条，两台都要换。
- 改了 css、js，要同时改 `index.html` 里对应的 `?v=`，否则浏览器还用旧缓存。
- 「忘记密码？」在 HTML 里要排在密码框后面，按 Tab 才会从用户名直接到密码；显示在右上角靠 CSS。
