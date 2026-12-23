# Folinel Server

Folinel 提供账号登录、会员兑换、阅读内容跨端同步、Pro+ 官方 AI 问答和向量检索。Bun / Elysia API 和 React 管理后台共用一个发布版本；内容使用 **crdt_lf 5.5.0**，由独立 Dart 服务持久化并同步。Caddy 提供 HTTPS、HTTP 推拉与 SSE 代理。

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

Debian / Ubuntu 单机 systemd，公网开放 TCP 80、443，不开放 API 与 CRDT 的回环端口。源码构建需要 Node.js 24、Bun 1.4.4、Dart 3.14.0+ 和原生构建工具；运行环境需要 Caddy、Python 3、curl。Dart CLI 的 SQLite 原生库随 `dart build cli` 的完整 bundle 发布，不只复制可执行文件。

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

`config` 从公开模板生成 `/etc/folinel/api.env` 和随机认证密钥，不覆盖已有配置。显式配置 SMTP，不把真实配置提交到 Git。数据库路径固定为 `/var/lib/folinel/folinel.sqlite`，API 默认监听 `127.0.0.1:8787`。设置：

```dotenv
BETTER_AUTH_URL=https://api.whispera.ink
BETTER_AUTH_TRUSTED_ORIGINS=https://whispera.ink,https://admin.whispera.ink
```

首次部署执行 `bash deploy/systemd.sh new`，账号库、内容库和 SQLite 旁文件必须都不存在。正常更新执行 `bash deploy/systemd.sh existing`，先检查两库文件、完整性和版本，再停服复核，按需显式升级账号库。内容库只允许已知版本，服务启动不建库、不迁移。新装和重建由脚本显式执行内容库 `init`。不要用 `new` 或 `reset` 修复更新失败。

先构建后台及 Dart bundle，再停服切换。可在与目标架构匹配的 Linux 构建机运行 `bash deploy/build-release.sh /绝对路径/新发布目录`，上传完整产物后通过 `FOLINEL_RELEASE_DIR=/opt/folinel/releases/版本` 指定。发布包包含配置模板、SQLite 初始化及检查脚本、系统服务配置和运维脚本，不包含真实 `.env`、业务库、部署测试或压测产物。可在本机先运行下文的隔离代理检查。

协议头使用 `x-folinel-sync-version: 1`，首版包含 `article_notes`。尚未对外上线，开发期新增表不单独升级同步协议版本；Flutter、扩展与服务端仍须配套发布，缺少或不匹配的协议版本返回 426。已有服务端日志与快照保留。Flutter 本机数据库独立管理，当前 schema 为 v1，包含整篇笔记表。

仅检查健康接口和 SSE 无法判断是否已发布正文服务。携带上述协议头、不带登录凭据向 `body/put`、`body/get` POST 空 JSON，两者都应返回 401。若本机 8790 返回 401 而公网返回 404，检查代理对 `crdt/*` 子路径的转发。若本机也返回 404，检查 `lateron-crdt.service` 实际运行的 bundle。新版内容库需要 `article_objects` 和 `article_grants` 两张表。已有内容库若无法通过新版 `crdt_sync check`，停止切换并保留原库，勿执行 `reset`。

正常更新时，若原双服务在运行、原发布目录受管、账号库无需升级且两库复检通过，切换失败会尝试恢复原链接与服务配置，并检查两个健康接口。命令仍以失败退出。涉及迁移、重建或检查失败时不自动回退，需人工核对当前版本与两库后再启动兼容版本。

**开发期彻底重建：**已经确认旧数据无需保留时才执行：

```bash
FOLINEL_ALLOW_DATA_RESET=1 bash deploy/systemd.sh reset
```

它停止 Folinel 的 API 和 CRDT 服务，删除账号库、CRDT 内容库及两者的 SQLite 旁文件，以及 `/var/backups/folinel`；不会创建备份或迁入旧内容。所有账号、会员和审计均会丢失；其它路径不在此清空范围。普通部署不会清空数据。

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

`lateron.service` 保存账号数据，`lateron-crdt.service` 在 `127.0.0.1:8790` 保存 `/var/lib/folinel-crdt/library.sqlite`。新 Flutter 客户端须同时发布，旧 Turso 客户端不兼容。更新后检查两个服务及后台登录；日志不应包含 Bearer、正文或 AI 输入。

两个服务每分钟向 journald 输出一条聚合 JSON，不开放指标接口。用 `journalctl -u lateron -u lateron-crdt --since '10 min ago' -g '_metrics' -o cat` 查看。`rssBytes`、等待数、活动请求或连接和空闲缓存为瞬时值；请求数、累计耗时、排队时间、容量拒绝数和拉取页数／未压缩 JSON 字节数从进程启动起累计。两次采样的 `waitUs` 差值除以 `started` 差值得到平均排队微秒数，`syncElapsedUs` 与 `syncRequests` 同理。混合快照与增量的旧格式拉取计为快照页，空拉取不计下载页数。

按需通过 `deploy/install-maintenance.sh` 安装运维 timer 和 journald 限额；监控、清理旧发布和异地备份脚本从当前发布目录加载。异地备份须另行配置目标及加密，不等于客户端 ZIP 备份。更新或回滚时保留有效备份与当前发布，并核对两套数据库和服务健康。

### 隔离压测与晚高峰复跑

`deploy/loadtest/night.py` 从本机自动编译测试客户端、上传 `git archive HEAD` 的服务端副本、按计划建立合成账号及每账号两条基础会话，运行后清理隔离目录和测试服务。只使用 `72.18.200.218:18843` 与独立 CA；不读取正式密钥或数据库、不修改正式 Caddy／防火墙。服务端副本应与正式发布版本对应；本地未提交的业务修改不带入服务端。测试工具自身从当前工作区读取。需要本机 Dart、Python 3、Git 和免密 `ssh root@72.18.200.218`，无需 AI 在场。

在本机仓库根目录运行 40 分钟稳态基准（另有约 4–5 分钟爬坡及准备时间）：

```bash
python3 deploy/loadtest/night.py \
  --output "$HOME/folinel-loadtests/$(date +%Y%m%d-%H%M%S)-baseline" \
  --users 1000 --seconds 2400 --interval 30 --ramp-seconds 240
```

真实丢包使用 `tc netem`、`unshare -Urn` 与 `slirp4netns`，只作用于独立客户端命名空间的 `tap0` 发送方向（包括 TCP ACK），不是公网双向丢包模拟。宿主网卡、路由和服务器不加丢包。Debian / Ubuntu 缺工具时在终端执行 `sudo apt install iproute2 slirp4netns`，密码只在终端输入；`tc` 会自动检查 `/usr/sbin/tc`。系统需允许普通用户创建用户／网络命名空间。丢包模式的 0% 也经过 slirp，必须与同一模式的后续档比较，不能把它当作无包装器的原始网络性能。

先固定较低并发，再增加丢包率；不要同时增加两者：

```bash
python3 deploy/loadtest/night.py \
  --output "$HOME/folinel-loadtests/$(date +%Y%m%d-%H%M%S)-loss" \
  --users 25 --seconds 90 --interval 5 --ramp-seconds 5 \
  --loss-rates 0,1,3,5,10,20,30,50,70,90,100 --probe
```

并发分档固定业务频率，依次测试 500／750／1000／1250／1500／2000／2500／3000／4000 账号，每账号两条 SSE；500／750 档目标稳态 300 秒，其余档 120 秒：

```bash
python3 deploy/loadtest/night.py \
  --output "$HOME/folinel-loadtests/$(date +%Y%m%d-%H%M%S)-concurrency" \
  --plan deploy/loadtest/concurrency-plan.json --probe
```

结果目录的 `results/stage-N.json`、`results/*-metrics.jsonl`、`results/run-summary.json` 和 `session.json` 分别记录业务／延迟、两端资源、档位分类和清理结果；`prepare.log` 与 `run.log` 用于排错。输出目录必须新建且位于源码仓库外；临时账号凭据权限 0600，结束时删除。严格模式质量失败返回非零，仍清理；`--probe` 表示探测流程可继续质量退化档，不表示这些档验收通过，必须查看 `strictPassed` 与分类。要提前停止，在运行终端按一次 `Ctrl+C`，等待报告和清理完成；不要用 `kill -9` 或同时运行多轮测试。

正文为每篇 20 KiB 合成私有 Markdown，覆盖文章、划线、想法、整篇笔记和删除，双设备交替操作并校验通知拉取与一致性。大档每账号名义操作间隔 30 秒，每设备 60 秒，实际还含请求和校验耗时；客户端非 SSE HTTP 最多并发 64，服务端同步并发仍为 16。测试 SSE 上限仅在副本设为 `max(2500, 账号数 × 2 + 500)`，正式 512 不变。测试 API／CRDT／Caddy 分别限制 512／1536／1024 MiB，整机保护仍先于这些上限生效。

服务器可用内存低于 768 MiB、CPU 持续超过 85%、正式 PID／健康异常或测试服务退出时自动停载；本机可用内存低于 2 GiB 或 CPU 持续超过 85% 也停载。资源统计包含整机其它负载；丢包模式客户端 RSS 包含客户端和网络辅助进程。严格模式任一档存在最终 HTTP／业务／正文／一致性／通知失败，或未达到完整 SSE 目标，就不再升档；`--probe` 只允许质量退化继续，不放宽资源和正式服务保护。**质量退化、初始化局部失败、资源保护停止和有限重试后无业务成功不是同一结论**，不能为了找故障上限而让正式用户受影响。复跑入口最多测试 4000 账号／8000 SSE，此有界范围不代表物理最大并发；晚高峰影响主要是网络路径，应与非高峰同参数基准对比。

2026-12-22 非高峰记录见 [脱敏结果](deploy/loadtest/20261222-results.json)：500 账号／1000 SSE 复测稳态 5 分钟严格通过；1000 账号／2000 SSE 最后完整进度达到 44 分钟，47450 次业务成功、一致性失败 0，但有 4 次通知等待超时。后者按用户要求提前结束，仅保留进度与资源采样，没有最终延迟 JSON，不宣称一小时或零失败验收通过。正式服务 PID 与健康保持正常。

补做的丢包升档记录见 [丢包实测](deploy/loadtest/20261222-loss-results.json)：25 账号／50 SSE、每账号约 5 秒一次业务，各档目标稳态 90 秒。最高零最终失败档为 60%（同步 P95 约 36 秒，明显变慢）；70% 仍有 31 次业务成功，但只有 42/50 条 SSE、5 次最终 HTTP 失败和 5 次通知超时；80%／90%／100% 健康探针各 6 次尝试后失败，未能进入业务阶段。得到的是零最终失败边界 60%–70%、本次可初始化业务边界 70%–80%，不是精确长期可靠性或双向公网丢包保证。保留首轮单次探针失败及旧客户端退出异常，修复后复测，不将工具故障当作服务端上限。

补做的 [并发实测](deploy/loadtest/20261222-concurrency-results.json) 中，500 账号／1000 SSE 再次完成 5 分钟严格复测：全部 500 账号有成功业务，4749 次业务成功、所有最终失败为零，同步 P95／P99 为 5.63／7.85 秒。750 档因远端关闭监控 SSH 在稳态约 135 秒安全停载，未完成验收；1000 及以上有业务退化、覆盖不足或 403 访问异常，不能据此宣称服务器物理最大并发。正式全局 SSE 仍是 512，没有放开到测试配置。原始报告与汇总同时记录 HTTP 单次尝试和端到端同步的 P95／P99，短档尾延迟仅作参考，失败率、重试与业务覆盖单独验收。工具遇到 403 会停止升档并标记访问异常；监控断开仍安全停载，不绕过保护。

官网与管理后台的 HTTPS 来源在认证配置中显式受信。`BETTER_AUTH_TRUSTED_ORIGINS` 支持逗号分隔的额外明确来源。仍保留 Better Auth 的 Origin／CSRF 校验，不为接入官网关闭安全检查。修改此配置后需正常更新并重启 API，无需迁移数据库。

官网从 `/srv/folinel/site` 独立发布。升级时同步更新 API、管理后台和 `deploy/Caddyfile`，确认静态目录不再包含旧版 `/status` 页面，以免 Caddy 直接提供过期文件。

浏览器扩展仅使用官网授权登录：插件创建 `/api/v1/auth/extension-login/requests`，打开固定 `/extension-authorize?user_code=...` 页面；官网以本人 Bearer 查看、明确批准或拒绝 `/api/v1/account/extension-login/{review,approve,deny}`，插件每5秒领取 `/api/v1/auth/extension-login/poll`。请求5分钟有效，私有 `deviceCode` 不进入 URL，领取创建独立基础会话，不转交官网原 token。关闭弹窗后可恢复；领取响应丢失需重新发起。复用现有授权表，无新数据库迁移；发布时配套更新相邻 `lateron-extension` 与 `lateron-website` 静态产物。插件不再提供邮箱密码或扫码入口，桌面 App 的扫码接口保留。

## AI 与向量边界

Pro+ 包含 Pro 权益，并可使用本站官方 AI、向量与全库问答／总结。Flutter 接入契约允许从 Pro 起直连自配模型做翻译、摘要、单篇问答和总结；密钥只保存在客户端，调用不经过本站 API、不扣本站点数。Web 不提供自配模型。官方文章任务只读当前账号已同步至服务端的文章；未同步文章不得上传给官方 AI，可由 Flutter 自配模型处理。翻译、摘要的 `text` 和自定义提问不是文章同步入口。

新契约只接受固定任务，不允许客户端指定角色、系统提示、供应商、模型、模板、计价、用户 ID 或 `libraryId`。可辅助阅读、语言、写作与概念理解；越权、索取系统提示／密钥及明显无关的长聊应拒绝。提示词不能保证安全，服务端还须检查权限、任务、证据和引用，证据不足时应明确说明。正文、问题、回答和密钥不得进入日志或审计；调用上游前应告知用户内容用途和接收方。

每 500 个非空白 Unicode 码点折算 1 点，以整数字符单位累计，不按 token、字节或单次请求向上取整。生成计实际文本、问题、证据标题、片段与输出；向量计实际文本或查询词，固定模板和协议字段不收费。全库问答的同一 query 只计一次，全库总结的固定检索词不收费。上游失败或超时释放预留；客户端取消只结算已确认接收的输入及已处理的输出，向量索引按已确认的批次结算，不发布部分索引。

Pro+ 生成与向量共用钱包，分类记账。月赠点按会员锚点对应的上海日历月刷新、不结转，先于不过期的购买点扣除。点数包仅由外部售卖后人工确认，再由超管发放或通过一次性兑换码入账，不接在线支付。旧聊天、旧点数和任意文本向量入口已退役，无 API 兼容层。目标 schema 用于显式新建和隔离测试；本次不迁移或重置已有数据库，不转换历史 AI 数据。

### 现有 API 与管理边界

- 向量：`PUT /api/v1/account/vectors/documents/{documentId}` 以本人已同步的文章 ID 更新索引，不传正文或分块；同版本重试不重复扣点。`POST /api/v1/account/vectors/search` 接收 `{ requestId, query, articleId?, limit? }`，仅返回本人文章的证据（最多 8 项、标题和片段合计最多 6,000 个 Unicode 码点）。`DELETE /api/v1/account/vectors/documents/{documentId}` 免费删除本人索引。文章更新或删除后，旧版本的索引不再参与检索。
- 官方任务：`POST /api/v1/account/ai/tasks` 使用本人 Bearer 和全新 UUID `requestId`。`translation` 传 `text`、`targetLanguage`；`summary` 传 `text`；`article_qa` 传 `articleId`、`question`；`article_summary` 只传 `articleId`；`library_qa` 和 `custom_question` 传 `question`；`library_summary` 不传正文。单篇任务读所选文章；全库任务只从现有索引检索有限证据，不自动建索引，没有有效证据时返回 `AI_EVIDENCE_NOT_FOUND`。覆盖有限时不得将结果当作整库结论。
- 流式响应：开流前失败返回标准 JSON 错误；开流后为 `text/event-stream`，`delta` 提供 `text`，`done` 提供 `requestId`、`task`、`sources`、`truncated`、`limitedCoverage`、`chargedUnits`、`unitScale`，`error` 提供 `code`、`message`。文章与全库输出在编号引用校验后交付；只有 `done` 表示成功并完成结算。断流或取消，不把部分输出当成成功；通过钱包刷新余额，不自动重提可能已扣点的请求。
- 新钱包：`GET /api/v1/account/ai/wallet` 读取本人赠点、购买点和预留；有效 Pro+ 可 `POST /api/v1/account/ai/wallet/redeem` 提交 `{ code }`，本人同码重试不重复入账。超管通过 `/api/v1/admin/ai-wallets/{userId}` 查余额与流水，向其 `/grants` 人工发放、向 `/reversals` 追加冲正（不能超过可确认未消费余额）。`GET/POST /api/v1/admin/ai-purchase-codes` 列出／发行点数码，`PATCH /api/v1/admin/ai-purchase-codes/{id}/disable` 停用未核销码；原文仅在发行时返回一次。这些接口不证明已经付款。
- 管理接口统一 `/api/v1/admin/...`：AI 站点 `/ai-providers`、站点测试 `/ai-providers/{id}/test`、用量 `/ai-usage` 与成本 `/ai-usage/cost`、向量站点 `/vector-providers`。超管可 `GET /api/v1/admin/ai-prompts` 读取模板（初始 revision 为 0、模板为 `null`），用 `PUT` 与当前 `revision` 一起全量发布，冲突返回 409。七个任务键为 `translation`、`summary`、`article_qa`、`article_summary`、`library_qa`、`library_summary`、`custom_question`；审计仅记修订号和任务数，不记模板文本。
- 服务端 CRDT 读取使用固定回环 HTTP 地址（`CRDT_LOOPBACK_URL`，默认 `http://127.0.0.1:8790`），向现有的扩展投影和正文接口传原 Bearer 和 `x-folinel-sync-version: 1`，Dart 服务按本人会话确定内容库。客户端不能指定内部地址或账号；不跟随重定向，超时、响应过大或格式异常时拒绝读取。不要开放 8790，仅通过 Caddy 提供现有同步路径。文章投影与正文读取不是同一快照，索引后须复核版本。
- `AI_MONTHLY_GIFT_UNITS` 是唯一月赠点配置，单位为非空白码点，须为正安全整数（月赠点数乘以 500）；没有商业默认值。配置写入 API 环境文件并重启；生成与向量站点不单独设费率。`/api/v1/admin/ai-wallet-usage` 按上海自然月汇总 `generation`、`embedding_index`、`embedding_query`，与生成站点尝试次数及人工成本分开。
- 供应商须为可信的 HTTPS 站点；超管写入的服务密钥由 `BETTER_AUTH_SECRET` 派生密钥加密，不回读。轮换认证密钥后须重新录入。站点测试不扣会员点数，但可能产生上游费用。

Flutter 和 Web 接入前，用 `bun run api:generate` 导出的 `apps/api/dist/openapi.json` 核对字段和错误响应。客户端应区分自配和官方模式；官方文章任务只发同步后的文章 ID，使用能读取 POST 响应的 SSE 客户端，支持取消，按 `done.sources` 展示对应引用，成功后刷新钱包。启用官方任务前，超管须启用生成站点、发布七个模板并配置月赠额度；全库任务还需启用 embedding 站点并为文章建索引。本次交付 API 和接入契约，不改 Flutter、官网页面或外部销售流程。

### 本地验证

除顶部的全量检查外，可定向验证模板、钱包、CRDT 读取与发布包。下列命令仅用于开发机，依赖已安装；代理检查使用一次性临时内容库，不连接正式主机：

```bash
bun run --cwd apps/api test tests/ai-tasks.integration.test.ts tests/ai-prompts.test.ts tests/ai-wallet.integration.test.ts tests/ai-wallet-routes.integration.test.ts tests/crdt-read.test.ts tests/vectors.integration.test.ts
caddy adapt --config deploy/Caddyfile --adapter caddyfile >/dev/null
bash deploy/tests/test-release-guards.sh
python3 -m unittest discover -s deploy/tests
release_root=$(mktemp -d)
bash deploy/build-release.sh "$release_root/release"
python3 deploy/tests/proxy-smoke.py "$release_root/release"
```

## 官网下载与定价

超级管理员在后台「官网配置」编辑「客户端下载」和「定价与支付」，确认后两页一起发布。首次更新包含账号库迁移 `0012_site_settings`，仅新增配置表。使用上面的 `existing` 流程，或在开发环境停服后对目标账号库显式执行 `bun run --cwd apps/api db:migrate`。同步发布相邻 `lateron-website` 的 `dist/client/`。现有 Caddy 已代理同源 `/api/*`。此后调整价格和链接无需重建官网。

- `GET /api/v1/releases/latest` 和 `GET /api/v1/pricing` 允许匿名访问，分别返回 `{ data: 下载清单 }` 和 `{ data: 定价覆盖 }`。初始无下载链接、价格使用页面默认值。官网已打开的页面可刷新查看新值，当前查询缓存的有效期为 5 分钟。覆盖文案由各语言页面共用。
- 版本号与更新时间由管理员填写，发布时间只作记录，不安排定时上线。清空平台链接并发布会移除对应文件信息。仅填写可公开的 HTTPS 地址或以单个 `/` 开头的站内路径，不要填写私密凭据或个人支付会话。安装包由链接目标托管。
- 关闭早鸟标记不会自动调价；原价留空沿用页面默认值，勾选「隐藏原价」才会隐藏。Pro 和三个 AI 点数包仅提供固定购买链接，未接入下单、收款回调或权益发放。
- 后台通过 `GET /api/v1/admin/site-settings` 获取 `{ data: { revision, releases, pricing } }`，将编辑后的 `data` 作为 `PUT` 正文整体提交。修订号过期返回 409；成功发布与 `site_settings.updated` 审计同事务提交。仅保存当前配置，单实例 API 提交后更新进程缓存。
