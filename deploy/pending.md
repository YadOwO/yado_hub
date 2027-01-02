# 下次发布要做的事

<!-- 上线时要额外做的事（加环境变量、改 nginx、执行 SQL）一条一行写在这里，发布后会挪进 deploy/releases/ -->

- 皮肤接口已上线（2026-12-30），两台都还是「什么都不显示」。1.9 上架前由维护者在管理端「皮肤」里给两台都选（2027 建议显示到 2027-01-31）；没选时 App 1.9 什么都不显示。发布时不要代选。
- 执行迁移 0015_announcement_close_kind（announcements 加两列次数，默认 0；放宽 announcement_receipts 的一条检查，旧记录不受影响），两台都要，先备份；要在新版 hub 启动前执行。公告从此分开记「点了知道了」和「划掉」：hub 要先于带这个改动的 App 版本上线，否则 App 报的关掉会被拒收、不会补报；和 yado_console 谁先谁后都行
- 登录页按 Tab 先停在「忘记密码」的修复（美国、广州都要做，和 hub 的代码谁先上都行）：用 `deploy/sign-in/` 的 `app.css`、`index.html` 换掉服务器上的登录页文件。
  1. 从 nginx 配置里找到 `/sign-in` 和 `/_yado/sign-in/` 对应的文件。现有文件的 sha256 应该是：页面 `4875f73ce1e7854407c1bb1736b81670f8fe7c9ba5b7d2978ba25418e98a1b96`，app.css `090d4bd6c6cee9a65b8137c2b12bdc2bb26ff6b3010109989459c0181de8ef14`；对不上说明有人改过，停下来告诉维护者。
  2. 两个文件先备份，再先换 app.css、后换页面，属主和权限照旧；直接写入原文件，不用重启 nginx。
  3. 验证：`https://accounts.yado1225.top` 和 `https://cn-accounts.yado1225.top` 的 `/sign-in` sha256 是 `450f9f88369d063bef8b7c2366ac684c778bfb4bafcfca7487847f8d6b6426bf`，`/_yado/sign-in/app.css` 是 `b070df01c2e5206236f84f60e14b7b48eaae7936828f214b31911aff5f69c387`；不对就用备份还原。
