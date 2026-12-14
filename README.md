# Folinel Server

Folinel 提供账号登录、会员兑换与阅读内容的跨端同步。Bun / Elysia API 和 React 管理后台共用一个发布版本；内容使用 **crdt_lf 5.5.0**，由独立 Dart 服务持久化并同步。Caddy 提供 HTTPS、HTTP 推拉与 SSE 代理。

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
(cd packages/folinel_crdt && dart pub get --enforce-lockfile && dart test)
(cd apps/crdt_sync && dart pub get --enforce-lockfile && dart analyze && dart test)
```

API 使用 Bun 1.4.4；Dart 服务需要 Dart 3.14.0+。Flutter 项目通过路径依赖复用 `packages/folinel_crdt`，客户端和服务端必须保持同版本定义。测试创建临时库，不发送真实邮件。

## 同步行为

- 客户端按源站和用户隔离本机数据库。正文、文件夹、标签、归类、划线、想法和阅读位置先在本机保存，再通过 HTTP 推拉同步；SSE 通知唤醒其他客户端拉取，断线恢复后补齐。
- Drift 阅读表与 CRDT 二进制日志在同一事务保存；远端合并后更新查询投影。CRDT 的变化和协议快照属于当前同步数据，不是导出的备份。
- 相同文章、起止位置及原引文的划线共用稳定身份。想法按设备保存时间取值，补传／重试不更新时间；设备时钟偏差会影响顺序。
- `GET /api/v1/account/library/crdt-access` 返回本人 `ownerId` 与 `libraryId`。同步入口为 `/api/v1/account/library/crdt/push`、`/pull` 和 `/events`，Bearer 只放请求头，不放 URL；客户端不能选其它账号的文档。
- 每个前台客户端保留一条 SSE，手动同步复用它。服务端监听实际网络连接的 EOF／错误，断开和写入超时会释放连接名额；同账号最多 16 条、全局最多 512 条活动 SSE 属于资源保护，不是登录设备额度。达到上限返回 429，客户端等待退避后恢复，不清除内容或退出账号。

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
BETTER_AUTH_TRUSTED_ORIGINS=https://admin.whispera.ink
```

首次部署执行 `bash deploy/systemd.sh new`；正常更新执行 `bash deploy/systemd.sh existing`。先构建后台及 Dart bundle，再停服切换。也可在匹配 Linux x64 的构建机运行 `bash deploy/build-release.sh /绝对路径/新发布目录`，上传完整产物后通过 `FOLINEL_RELEASE_DIR=/opt/folinel/releases/版本` 指定。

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
