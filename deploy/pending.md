# 下次发布要做的事

<!-- 上线时要额外做的事（加环境变量、改 nginx、执行 SQL）一条一行写在这里，发布后会挪进 deploy/releases/ -->

## 换头像、改昵称（广州先过内容审核）

> 2026-12-14 已做完：
> - 下面阿里云 RAM、内容安全、CDN 缓存（改成 1 天）、腾讯云桶和子用户都已配好；
> - 两台服务器的 `/opt/yado/yado-hub/.env` 已写入头像和审核的环境变量，备份在 `/opt/yado/backups/yado-hub.env.bak-20261214_*-avatar`；
> - dev 已配好并用真实接口测通。
>
> 发布时只剩：迁移 0008、发布 hub、发 App、改 Logto 只读、上线后验证、清理。

- 上线顺序：先迁移、配好两台 hub 并发布 → 再发用新接口的 App → 最后把各 Logto 账户中心的 name、avatar 改成只读。顺序不能反：
  先改只读的话，新 App 没上架前用户改不了昵称；hub 没上线时新 App 换头像、改昵称会 404
- 迁移 0008（建 yado_hub.content_moderation_records）：新镜像上线前按 README「数据库迁移」执行；只建表，旧镜像不受影响。两台服务器（美国、广州）和 dev 都要做
- 阿里云 RAM，头像 OSS（广州线上与 dev 各新建一个 RAM 用户，只开 OpenAPI 调用访问，不开控制台登录）。
  按环境给权限，不按产品：路径是 `{环境}/{产品}/{用户 ID}/…`，产品在环境下面一层，给 `prod/*` 就覆盖了所有产品；不要给整个桶，否则 dev 的密钥能删线上的头像。
  原来只能写 `yadoA/*` 的那个 RAM 用户（AccessKey 打包进过 App 开发版）不要改来用，新版 App 合进去后停用：
  - 广州线上（例如 `yado-hub-avatar-prod`）与 dev（`yado-hub-avatar-dev`）共用桶 `yado-avatars`，各自只能动自己的文件夹，策略里把 `prod` 换成 `dev` 即为 dev 的：
    ```json
    {
      "Version": "1",
      "Statement": [
        {
          "Effect": "Allow",
          "Action": ["oss:PutObject", "oss:GetObject", "oss:DeleteObject"],
          "Resource": ["acs:oss:*:*:yado-avatars/prod/*"]
        },
        {
          "Effect": "Allow",
          "Action": ["oss:ListObjects"],
          "Resource": ["acs:oss:*:*:yado-avatars"],
          "Condition": { "StringLike": { "oss:Prefix": ["prod/*"] } }
        }
      ]
    }
    ```
- 阿里云 CDN `avatar.yado1225.top` 的「缓存配置 → 缓存过期时间」：不能有把 jpg（或所有文件）缓存超过 1 天的规则，没有规则时按源站的
  `Cache-Control: public, max-age=86400`。否则删掉的头像（换掉的、注销用户的）在 CDN 上还能按旧地址打开更久
- 腾讯云 COS，美国的头像（美国服务器在腾讯云，头像也放腾讯云硅谷，不放阿里云）：
  - 新建桶：地域「硅谷（美西）」`na-siliconvalley`，名字例如 `yado-avatars`（控制台会自动接上 APPID，完整桶名形如 `yado-avatars-1250000000`），
    访问权限「私有读写」，不开版本控制（开了的话禁止覆盖不起作用）
  - 桶的「权限管理 → Policy 权限设置」加一条：所有用户（匿名）只允许「GetObject（下载对象）」，范围只到 `prod/` 目录；
    不要把桶改成「公有读私有写」，那样别人可能能列出所有用户的文件夹。头像地址用桶的默认域名，不需要 CDN
  - 访问管理（CAM）新建子用户（例如 `yado-hub-avatar-us`），只开「编程访问」，不开控制台登录；授权一条自定义策略（把 APPID 和桶名换成实际的）：
    ```json
    {
      "version": "2.0",
      "statement": [
        {
          "effect": "allow",
          "action": ["name/cos:PutObject", "name/cos:GetObject", "name/cos:DeleteObject", "name/cos:DeleteMultipleObjects"],
          "resource": ["qcs::cos:na-siliconvalley:uid/1250000000:yado-avatars-1250000000/prod/*"]
        },
        {
          "effect": "allow",
          "action": ["name/cos:GetBucket"],
          "resource": ["qcs::cos:na-siliconvalley:uid/1250000000:yado-avatars-1250000000/*"]
        }
      ]
    }
    ```
    这个桶只放美国线上的头像，所以列举（GetBucket）给整个桶也没关系
  - 建好后告诉我桶名，我用不带密钥的请求核对：`prod/` 下的文件能匿名下载、桶不能匿名列举
- 阿里云内容安全：只给广州服务器用。开通「内容安全」（增强版，按量付费），在控制台确认「头像图片检测」（profilePhotoCheck）
  和「用户昵称检测_专业版」（nickname_detection_pro）可用；建一个 RAM 用户（例如 `yado-hub-green`，只开 OpenAPI 调用访问），授权系统策略
  `AliyunYundunGreenWebFullAccess`（或只放行 `yundun-greenweb:ImageModeration`、`yundun-greenweb:TextModerationPlus` 的自定义策略）。
  审核服务是用 hub 生成的临时下载地址去下载图片的，**不需要**再给内容安全授权读 OSS（AliyunCIPScanOSSRole），做了也没关系
- 环境变量：
  - 广州 `/opt/yado/yado-hub/.env`：`AVATAR_ENV=prod`、`AVATAR_ACCESS_KEY_ID`、`AVATAR_ACCESS_KEY_SECRET`（服务商、桶、地域、公开地址用默认值），
    以及 `CONTENT_MODERATION_ACCESS_KEY_ID`、`CONTENT_MODERATION_ACCESS_KEY_SECRET`
  - 美国 `/opt/yado/yado-hub/.env`：`AVATAR_STORAGE=tencent-cos`、`AVATAR_ENV=prod`、`AVATAR_BUCKET=<桶名-APPID>`、`AVATAR_REGION=na-siliconvalley`，
    两个 AccessKey 填腾讯云子用户的 SecretId、SecretKey；`AVATAR_PUBLIC_BASE_URL` 不写（默认桶的域名）；**不配** CONTENT_MODERATION_*
  - dev（mini 的 `~/yado-dev/compose.yaml` 的 yado-hub）：`AVATAR_ENV=dev` 和 dev 的两个 AccessKey；要在 dev 上试审核就也配 CONTENT_MODERATION_*
  - 只配一个 AccessKey 按未配置处理；配了头像 AccessKey 却没配 AVATAR_ENV 时 hub 起不来
- nginx：不用改。头像上限 1 MiB，hub 的 nginx 已经是 `client_max_body_size 3m`
- 新 App 发布后，把各 Logto 账户中心的 `name`、`avatar` 改成 `ReadOnly`（`username` 已经是 ReadOnly），三处都要改：
  美国、广州服务器的 `/opt/yado/scripts/logto/logto-setup.mjs`，mini 的 `~/yado-dev/scripts/logto-setup.mjs`，改完各跑一次配置脚本。
  改完之后旧版 App 改昵称会失败（提示暂时无法修改）；广州如果想尽快堵住「改昵称不审核」，可以不等旧版用户更新就先改
- 上线后验证：
  - 两台 hub 启动日志里没有「未配置 AVATAR_ACCESS_KEY_ID」的 warn；广州没有「未配置 CONTENT_MODERATION_ACCESS_KEY_ID」，美国有这条是正常的
  - 广州：用测试账号在 App 里换一次头像、改一次昵称，hub 日志出现 `avatar_moderated`、`name_moderated`（`isAllowed: true`）和 `avatar_changed`；
    `SELECT kind, is_allowed, risk_level, labels FROM yado_hub.content_moderation_records ORDER BY created_at DESC LIMIT 5` 有对应的行；
    再换一次头像，OSS 里这个用户的文件夹只剩一个文件（美国看 COS 的桶）
  - 美国：换一次头像，日志有 `avatar_changed`（`isModerated: false`），没有 `avatar_moderated`；App 里头像能显示（地址是 COS 桶的域名）
  - 注销测试账号：日志里 `account_deletion_step` 依次出现 `moderation_records`、`avatars`（`fileCount` 大于 0），桶里 `prod/yadoa/<用户 ID>/` 已空
- 清理：桶里旧的 `yadoA/` 文件夹只有开发期的测试头像，可以在 OSS 控制台手动删掉；iOS 开发包里原来那个长期 AccessKey 对应的 RAM 用户可以停用
  （新 App 已经不用它了）
