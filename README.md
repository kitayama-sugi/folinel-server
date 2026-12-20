# Folinel Server

Folinel 提供账号登录、会员兑换、阅读内容跨端同步和 Pro+ 向量检索。Bun / Elysia API 和 React 管理后台共用一个发布版本；内容使用 **crdt_lf 5.5.0**，由独立 Dart 服务持久化并同步。Caddy 提供 HTTPS、HTTP 推拉与 SSE 代理。

不再使用 Turso、设备绑定、登录台数限制或设备／会话管理界面。保留基础登录、退出、扫码授权和账号安全撤销。客户端 ZIP 导入／导出及自动备份已经移除；旧内容不迁入 CRDT。

## 开发与验证

```bash
bun install --frozen-lockfile
bun run dev
bun run dev:admin
bun run typecheck
bun run lint
bun run test
bun run api:generate
bun run build
(cd packages/folinel_crdt && dart pub get --enforce-lockfile && dart analyze && dart test)
(cd apps/crdt_sync && dart pub get --enforce-lockfile && dart analyze && dart test)
bash deploy/tests/test-release-guards.sh
python3 -m unittest discover -s deploy/tests
```

API 使用 Bun 1.4.4；Dart 服务需要 Dart 3.14.0+。Flutter 项目通过路径依赖复用 `packages/folinel_crdt`，客户端和服务端必须保持同版本定义。测试创建临时库，不发送真实邮件。

## 同步行为

- 客户端按源站和用户隔离本机数据库。文件夹、标签、归类、划线、想法、阅读位置及完成的单篇 AI 问答先在本机保存，再通过 HTTP 推拉同步；SSE 通知唤醒其他客户端拉取，断线恢复后补齐。CRDT 只保存正文版本引用，Markdown 通过独立授权接口传输。严格确认的公开文章按内容哈希跨账号去重，私人或不确定来源按账号隔离；服务端校验正文哈希，并只向发布了该引用的账号提供读取权限。释放正文授权延迟 30 天回收。
- Drift 阅读表与 CRDT 日志同事务保存。普通编辑只追加新增日志，远端增量按主键和关联更新投影。快照替换时核对并保留未覆盖的修改。快照属于同步状态，不是导出的备份。AI 仅同步已完成轮次和限长引用摘录；草稿、失败内容、选区锚点和服务凭据不上传。
- 相同规范链接或相同平台内容标识的文章归并到一个稳定 ID。重抓保留历史身份，划线和想法随文章归并。更新共享定义后应配套发布 Dart 同步服务和 Flutter 客户端，部署前用新发布包检查内容库结构。
- 服务端每个内容库的增量超过 500 条时，将较早的变更合入快照，优先保留本批新变更。每次压缩最多保留 128 条、合计不超过 4 MiB 的增量数据。已覆盖快照版本的客户端只拉取缺失的增量；其余客户端先补快照，再拉后续变更。快照和增量一起提交，重启后沿用相同的同步进度。
- 相同文章、起止位置及原引文的划线共用稳定身份。想法和整篇笔记按设备保存时间取值，补传／重试不更新时间；设备时钟偏差会影响顺序。整篇笔记按文章独立保存在 `article_notes`，清空也保留编辑时间。客户端和服务端配套使用协议 v1。
- `GET /api/v1/account/library/crdt-access` 返回本人 `ownerId` 与 `libraryId`。同步入口为 `/api/v1/account/library/crdt/` 下的 `push`、`pull`、`events`、`extension`、`body/put` 和 `body/get`，Bearer 只放请求头，不放 URL；客户端不能选其它账号的文档。
- 扩展的 `POST extension` 传 `{version?}` 读取版本和有变化时的全库文章、标注、笔记；传 `{operation}` 写入 `save/delete/note/add/color/thought/remove`。保存前先上传私有正文。服务端将修改转换为原文档的 CRDT 操作，提交正文授权与变更后通知原生客户端。浏览器不持有二进制日志。
- 首次 HTTP 拉取确认服务端版本和分页能力后，上传、下载可并行且分别退避。下载挂起或报错时本地修改仍可上传；上传回执不能代替本机合并，也不会清除下载错误。仅 SSE 返回 426 时直接进入低频轮询，由 HTTP 推拉确认版本是否兼容。
- 客户端为每个同步服务实例在内存中生成随机 UUID，通过可选请求头 `x-folinel-sync-client` 关联 Push 和 SSE。写入成功且内容改变后，仅跳过同一内容库中唯一匹配的连接；标识缺失、无效或重复时仍通知所有连接。标识不落库、不参与鉴权，不需要设备绑定或协议升级。
- 每个前台客户端最多保留一条 SSE，手动同步复用健康连接。服务端监听实际网络连接的 EOF／错误，断开和写入超时会释放连接名额；同账号最多 16 条、全局最多 512 条活动 SSE 属于资源保护，不是登录设备额度。SSE 返回 429 不影响账号和 HTTP 推拉。连续 3 次通知连接失败后，客户端每隔 5 分钟尝试重连，前台每 3 分钟通过 HTTP 补拉；重新连接时立即补拉并停止轮询。
- 同步服务最多保留 64 个空闲内容库缓存，按最近访问顺序淘汰，空闲超过 10 分钟卸载。快照、增量和下载分片缓存合计按 96 MiB 原始载荷估算。文档和下载快照合计超限时，若快照自身可放入预算，只保留可续传的快照；快照替换时旧游标从新对象首片恢复。超预算载荷不保留，不删除 SQLite 数据。这个预算不等于进程内存上限。推拉最多同时处理 16 个请求，单库读写队列含执行中最多 4 个；未完成上传最多 64 个、合计 160 MiB，单对象最多 128 MiB。临时满载返回 429，单对象过大返回 413。
- 旧 `/api/v1/account/sync-notifications` 及其事件流已下线，历史迁移表保留。同步更新只使用 CRDT 的 `/events`。

## 部署

Debian / Ubuntu 单机 systemd，公网开放 TCP 80、443。安装 Bun 1.4.4、Dart 3.14.0+、Caddy、Git、Python 3、curl 和原生构建工具。Dart CLI 的 SQLite 原生库随 `dart build cli` 的完整 bundle 发布，不只复制可执行文件。

| 域名 | 用途 |
| --- | --- |
| `whispera.ink` | 官网 `/srv/folinel/site`，并代理账号 API 与同步 |
| `www.whispera.ink` | 跳转根域名 |
| `admin.whispera.ink` | 后台静态文件，同源代理 API |
| `api.whispera.ink` | API、CRDT HTTP 推拉与 SSE |

在仓库根目录以 root 执行：

```bash
bash deploy/systemd.sh config
nano /etc/folinel/api.env
```

显式配置认证密钥和 SMTP；不把配置提交到 Git。数据库路径固定为 `/var/lib/folinel/folinel.sqlite`，API 默认监听 `127.0.0.1:8787`。设置：

```dotenv
BETTER_AUTH_URL=https://api.whispera.ink
BETTER_AUTH_TRUSTED_ORIGINS=https://whispera.ink,https://admin.whispera.ink
```

首次部署执行 `bash deploy/systemd.sh new`，账号库、内容库和 SQLite 旁文件必须都不存在。正常更新执行 `bash deploy/systemd.sh existing`，先检查两库文件、完整性和版本，再停服复核，按需显式升级账号库。内容库只允许已知版本，服务启动不建库、不迁移。新装和重建由脚本显式执行内容库 `init`。不要用 `new` 或 `reset` 修复更新失败。

先构建后台及 Dart bundle，再停服切换。也可在匹配 Linux x64 的构建机运行 `bash deploy/build-release.sh /绝对路径/新发布目录`，上传完整产物后通过 `FOLINEL_RELEASE_DIR=/opt/folinel/releases/版本` 指定。服务器有 Caddy 时可先执行 `python3 deploy/tests/proxy-smoke.py /绝对路径/新发布目录`，仅在回环地址使用临时数据库测试正文接口、推拉和 SSE。

协议头使用 `x-folinel-sync-version: 1`，首版包含 `article_notes`。尚未对外上线，开发期新增表不单独升级同步协议版本；Flutter、扩展与服务端仍须配套发布，缺少或不匹配的协议版本返回 426。已有服务端日志与快照保留。Flutter 本机数据库独立管理，当前 schema 为 v1，包含整篇笔记表。

仅检查健康接口和 SSE 无法判断是否已发布正文服务。携带上述协议头、不带登录凭据向 `body/put`、`body/get` POST 空 JSON，两者都应返回 401。若本机 8790 返回 401 而公网返回 404，检查代理对 `crdt/*` 子路径的转发。若本机也返回 404，检查 `folinel-crdt.service` 实际运行的 bundle。新版内容库需要 `article_objects` 和 `article_grants` 两张表。已有内容库若无法通过新版 `crdt_sync check`，停止切换并保留原库，勿执行 `reset`。

正常更新时，若原双服务在运行、原发布目录受管、账号库无需升级且两库复检通过，切换失败会尝试恢复原链接与服务配置，并检查两个健康接口。命令仍以失败退出。涉及迁移、重建或检查失败时不自动回退，需人工核对当前版本与两库后再启动兼容版本。

**开发期彻底重建：**已经确认旧数据无需保留时才执行：

```bash
FOLINEL_ALLOW_DATA_RESET=1 bash deploy/systemd.sh reset
```

它停 Folinel 服务，删除账号 SQLite 及旁文件、旧 Turso 内容、新 CRDT 内容和 `/var/backups/folinel`，不建立备份、不迁入旧内容。所有账号、会员和审计也会丢失；配置、官网、系统和其它项目不删除。普通部署不会清空数据。

首个超级管理员需在交互终端重新初始化：

```bash
(cd /opt/folinel/current/apps/api && runuser -u folinel -- ../../bun --env-file=/etc/folinel/api.env scripts/init-super-admin.ts)
```

安装同版本 Caddy 配置，在 `/etc/caddy/Caddyfile` 顶层导入 `/etc/caddy/folinel.caddy`；保留其它项目的站点：

```bash
install -m 0644 deploy/Caddyfile /etc/caddy/folinel.caddy
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
curl -fsS https://api.whispera.ink/health
curl -fsSI https://admin.whispera.ink/
```

`folinel.service` 保存账号数据，`folinel-crdt.service` 在 `127.0.0.1:8790` 保存 `/var/lib/folinel-crdt/library.sqlite`。新 Flutter 客户端须同时发布，旧 Turso 客户端不兼容。更新后检查两个服务及后台登录；日志不应包含 Bearer、正文或 AI 输入。

两个服务每分钟向 journald 输出一条聚合 JSON，不开放指标接口。用 `journalctl -u folinel -u folinel-crdt --since '10 min ago' -g '_metrics' -o cat` 查看。`rssBytes`、等待数、活动请求或连接和空闲缓存为瞬时值；请求数、累计耗时、排队时间、容量拒绝数和拉取页数／未压缩 JSON 字节数从进程启动起累计。两次采样的 `waitUs` 差值除以 `started` 差值得到平均排队微秒数，`syncElapsedUs` 与 `syncRequests` 同理。混合快照与增量的旧格式拉取计为快照页，空拉取不计下载页数。

官网与管理后台的 HTTPS 来源在认证配置中显式受信。`BETTER_AUTH_TRUSTED_ORIGINS` 支持逗号分隔的额外明确来源。仍保留 Better Auth 的 Origin／CSRF 校验，不为接入官网关闭安全检查。修改此配置后需正常更新并重启 API，无需迁移数据库。

官网从 `/srv/folinel/site` 独立发布。升级时同步更新 API、管理后台和 `deploy/Caddyfile`，确认静态目录不再包含旧版 `/status` 页面，以免 Caddy 直接提供过期文件。

浏览器扩展仅使用官网授权登录：插件创建 `/api/v1/auth/extension-login/requests`，打开固定 `/extension-authorize?user_code=...` 页面；官网以本人 Bearer 查看、明确批准或拒绝 `/api/v1/account/extension-login/{review,approve,deny}`，插件每5秒领取 `/api/v1/auth/extension-login/poll`。请求5分钟有效，私有 `deviceCode` 不进入 URL，领取创建独立基础会话，不转交官网原 token。关闭弹窗后可恢复；领取响应丢失需重新发起。复用现有授权表，无新数据库迁移；发布时配套更新相邻 `lateron-extension` 与 `lateron-website` 静态产物。插件不再提供邮箱密码或扫码入口，桌面 App 的扫码接口保留。

## Pro+ 向量服务

1. 按上面的 `existing` 流程停服、升级并同步发布 API 和后台。迁移 `0013_vectors` 在账号 SQLite 新增站点、价格、向量索引和请求流水四张表。服务不会自动迁移，也不会读取 CRDT 内容或自动建索引。
2. 配置已有的月度点数环境变量 `AI_MONTHLY_POINTS`、`AI_INPUT_POINTS_PER_1000_CHARS`、`AI_OUTPUT_POINTS_PER_1000_CHARS`（均为正整数），重启 API。向量服务共用 Pro+ 当月余额，实际单价在后台单独设置。保管好 `BETTER_AUTH_SECRET`，站点密钥使用由它派生的密钥加密保存，更换后需重新录入所有站点密钥。
3. 超级管理员在「向量服务」填写每千个非空白字符的点数（正整数），添加最多 10 个兼容 OpenAI Embeddings 的站点。填入 HTTPS 公网域名与 API 前缀，如 `https://api.example.com/v1`，服务端自动追加 `/embeddings`。各站点使用同一个 Qwen3-Embedding-8B 模型，可填写 `Qwen/Qwen3-Embedding-8B` 等带命名空间的标识。密钥只写，原地址留空密钥即可保留，修改地址须重填。保存前核对顺序、启停和单站超时（1–30 秒，默认 8 秒）。未配置、无启用站点时不提供付费调用。
4. 保存后可单独测试每个站点。测试发送固定文本，不扣会员点数，可能产生上游费用。故障时按优先级切换，站点暂停 60 秒后可再次尝试，总调用时限 45 秒。上游拒绝输入（400、413、422）会尝试下一站，不暂停该站。一次请求可能把同一段文本发给多个站点并分别产生上游费用。只启用可信站点，客户端提交前应告知用户文本用途及接收方。

客户端使用本人 Bearer。付费请求须带全新的 UUID `requestId`；同一账号重复使用已有编号返回 409，不重复扣点或回放结果。每个账号每分钟最多 60 次付费调用。每条文本最多 8192 个 UTF-16 代码单元，每批最多 32 条，合计最多 32768 个代码单元。按用户输入的非空白 Unicode 码点计价，查询指令不计费。成功返回的 `chargedUnits` 每 1000 单位为 1 点。失败归还原周期预留；异常中断后每分钟回收超过 2 分钟的未结算预留。余额不足返回 402，未开通 Pro+ 返回 403，站点不可用返回 503。

| 接口 | 用途 |
| --- | --- |
| `POST /api/v1/account/vectors` | `{ requestId, purpose: "document" 或 "query", input: 字符串或字符串数组 }`，按输入顺序返回 `vectors`。 |
| `PUT /api/v1/account/vectors/documents/{documentId}` | `{ requestId, chunks: [{ chunkId, text }] }`，成功后整篇替换，片段 ID 不可重复。 |
| `POST /api/v1/account/vectors/search` | `{ requestId, query, limit? }`，按余弦相似度降序返回本人 `matches`（文档 ID、片段 ID、得分），默认 10 条，最多 50 条。 |
| `DELETE /api/v1/account/vectors/documents/{documentId}` | 免费删除本人文档的全部向量，会员过期后仍可清理。更新进行中返回 409，稍后再试。 |

上游返回 4096 维时取前 1024 维，也接受 1024 维结果，统一做 L2 归一化。站点测试只能校验返回格式和向量有效性，需自行确认上游实际部署的是相同模型。检索使用 libSQL 对本人片段做精确扫描，耗时随片段数增长。索引保存标识和向量，计费流水保存请求摘要、用量与价格，不保存片段或查询原文。标识使用不含正文的稳定 ID。客户端负责在内容更新、删除时主动维护索引；单独生成向量不会自动入库。

## 官网下载与定价

超级管理员在后台「官网配置」编辑「客户端下载」和「定价与支付」，确认后两页一起发布。首次更新包含账号库迁移 `0012_site_settings`，仅新增配置表。使用上面的 `existing` 流程，或在开发环境停服后对目标账号库显式执行 `bun run --cwd apps/api db:migrate`。同步发布相邻 `lateron-website` 的 `dist/client/`。现有 Caddy 已代理同源 `/api/*`。此后调整价格和链接无需重建官网。

- `GET /api/v1/releases/latest` 和 `GET /api/v1/pricing` 允许匿名访问，分别返回 `{ data: 下载清单 }` 和 `{ data: 定价覆盖 }`。初始无下载链接、价格使用页面默认值。官网已打开的页面可刷新查看新值，当前查询缓存的有效期为 5 分钟。覆盖文案由各语言页面共用。
- 版本号与更新时间由管理员填写，发布时间只作记录，不安排定时上线。清空平台链接并发布会移除对应文件信息。仅填写可公开的 HTTPS 地址或以单个 `/` 开头的站内路径，不要填写私密凭据或个人支付会话。安装包由链接目标托管。
- 关闭早鸟标记不会自动调价；原价留空沿用页面默认值，勾选「隐藏原价」才会隐藏。Pro 和三个 AI 点数包仅提供固定购买链接，未接入下单、收款回调或权益发放。
- 后台通过 `GET /api/admin/v1/site-settings` 获取 `{ data: { revision, releases, pricing } }`，将编辑后的 `data` 作为 `PUT` 正文整体提交。修订号过期返回 409；成功发布与 `site_settings.updated` 审计同事务提交。仅保存当前配置，单实例 API 提交后更新进程缓存。
