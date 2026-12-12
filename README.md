# Folinel Server

Folinel 为阅读客户端提供账号、设备登录、会员兑换，以及文章、批注和阅读进度的跨设备同步。账号、设备、会员和审计保存在 API 的 SQLite 中；每个账号的阅读内容单独保存在自托管 Turso Sync 库。一个 Git 版本同时发布 Bun / Elysia API 和 React 管理后台。Caddy 提供 HTTPS、静态文件和同步网关。

## 部署

适用于使用 systemd 的 Debian / Ubuntu 单机服务器。以下命令以 `root` 执行。四个域名可以指向同一台服务器，公网只需为 Web 流量放通 TCP 80、443：

| 地址 | 用途 |
| --- | --- |
| `whispera.ink` | 官网；静态文件单独放在 `/srv/folinel/site/`。兼容旧客户端的 `/api/*` 和 `/health`。 |
| `www.whispera.ink` | 永久跳转到不带 `www` 的官网，保留路径和查询参数。 |
| `admin.whispera.ink` | 管理后台；浏览器同源访问 `/api/*`，由 Caddy 转给 API。 |
| `api.whispera.ink` | 客户端 API 和 Turso 同步网关；API 健康检查为 `/health`。 |

### 1. 安装依赖并获取源码

```bash
apt-get update
apt-get install -y ca-certificates curl git unzip xz-utils openssl iproute2 util-linux nano caddy python3
curl -fsSL https://bun.com/install | bash -s 'bun-v1.4.4'
export PATH="$HOME/.bun/bin:$PATH"
git clone https://github.com/kitayama-sugi/folinel-server.git
cd folinel-server
```

安装 [Turso 0.8.4 官方 CLI](https://github.com/tursodatabase/turso/releases/tag/v0.8.4)。以下包和摘要适用于 **Linux x86_64**：

```bash
(
  set -eu
  work=$(mktemp -d)
  cd "$work"
  curl -fL -o turso.tar.xz https://github.com/tursodatabase/turso/releases/download/v0.8.4/turso_cli-x86_64-unknown-linux-gnu.tar.xz
  echo '8d30a4eb1b9f1d674067cbc13c9f30c33b5448488f1a90e55deafb1c5525793b  turso.tar.xz' | sha256sum -c -
  tar -xf turso.tar.xz
  install -m 0755 "$(find . -type f -name tursodb -print -quit)" /usr/local/bin/tursodb
  /usr/local/bin/tursodb --version
)
```

### 2. 配置并发布 API 和管理后台

全新安装或换机前，先准备配置。换机沿用新版数据时，恢复同次停服备份中的 `/etc/folinel/api.env`、整个 `/var/lib/folinel/` 和整个 `/var/lib/folinel-turso/`，包括数据库旁文件。已有旧协议账号库首次切换时，保留账号，从空的 Turso 内容库开始。

```bash
bash deploy/systemd.sh config
nano /etc/folinel/api.env
```

`config` 会为全新安装生成 `BETTER_AUTH_SECRET`，保留已有配置。将以下两项写入 `/etc/folinel/api.env`；从旧版本升级时也要补上管理后台来源：

```dotenv
BETTER_AUTH_URL=https://api.whispera.ink
BETTER_AUTH_TRUSTED_ORIGINS=https://admin.whispera.ink
```

- 恢复旧库时沿用原 `BETTER_AUTH_SECRET`。管理后台使用完整、精确的 HTTPS 来源。
- 邮件默认使用 Resend：`SMTP_PASSWORD` 填 API Key，`SMTP_FROM` 保持 `noreply@whispera.ink`，发件域须已验证。
- `SQLITE_DATABASE_PATH` 须为 `/var/lib/folinel/folinel.sqlite`。API 默认监听 `127.0.0.1:8787`；其余配置见 [环境变量模板](apps/api/.env.example)。

按数据库状态**选一条**命令。脚本先从当前 Git 提交构建管理后台、安装 API 生产依赖，准备成功后再停服处理数据库并切换版本。服务器无需常驻 Node.js 或 Vite。

| 数据库状态 | 在仓库根目录执行 |
| --- | --- |
| 首次部署，账号和内容均从零开始 | `bash deploy/systemd.sh new` |
| 已有旧协议账号库，首次切换并**丢弃旧阅读内容** | `bash deploy/systemd.sh fresh-content` |
| 更新现有 Turso 部署，或已恢复新版账号和内容两个目录 | `bash deploy/systemd.sh existing` |

执行 `curl -fsS http://127.0.0.1:8787/health`，预期返回 `{"data":{"status":"ok"}}`。
`folinel-turso.service` 以独立账号监听 `127.0.0.1:8790`，数据位于 `/var/lib/folinel-turso/content/`。`new` 和 `fresh-content` 只创建尚不存在的内容目录；`existing` 直接复用已有目录，目录缺失会在停 API 前报错。

新库需要首个超级管理员时，在服务器交互终端执行以下命令，按提示核对数据库并设置邮箱和密码：

```bash
(cd /opt/folinel/current/apps/api && runuser -u folinel -- ../../bun --env-file=/etc/folinel/api.env scripts/init-super-admin.ts)
```

### 3. 开启公网 HTTPS

将[四域名站点](deploy/Caddyfile)与它导入的 [Turso 网关](deploy/folinel-turso.caddy)安装到同一目录：

```bash
install -m 0644 deploy/Caddyfile /etc/caddy/folinel.caddy
install -m 0644 deploy/folinel-turso.caddy /etc/caddy/folinel-turso.caddy
```

在 `/etc/caddy/Caddyfile` 顶层加入一行 `import /etc/caddy/folinel.caddy`。已有同名站点时先合并，保留其他站点。若 Cloudflare 已为 `www` 配置重定向，可从安装副本移除 `www` 站点块，交给 Cloudflare 处理。官网内容独立发布；目录中还没有 `index.html` 时官网首页返回 404，管理后台和 API 可以先使用。

```bash
caddy validate --config /etc/caddy/Caddyfile && systemctl enable --now caddy && systemctl reload caddy
curl -fsS https://api.whispera.ink/health
curl -fsSI https://admin.whispera.ink/
```

API 应返回相同的 `ok`，管理后台应返回 HTTP 200；用浏览器打开 `https://admin.whispera.ink` 登录。使用 Cloudflare 代理时，源站证书有效后采用 **Full (strict)**。本机检查失败可用 `journalctl -u folinel -n 50 --no-pager` 查看日志。

首次部署后，在仓库根目录运行 `bash deploy/install-maintenance.sh` 可启用旧发布目录清理，并设置系统 journald 的日志保留上限。

公网只向 SDK 提供 `POST /pull-updates` 和 `POST /v2/pipeline`。Caddy 对每个请求调用 `GET /api/v1/account/library/turso-access`，按 API 返回的库名转发，不向 Turso 转交 Bearer、Cookie 或设备凭据。推送后的更新提示仍走 Folinel 的无正文通知和 SSE；复制游标由 SDK 管理。

### 已有账号首次切换到空内容库

在停服窗口使用上面的 `fresh-content` 命令，并按第 3 步发布同版本网关和配套客户端。脚本显式升级原账号 SQLite：`0010_drop_legacy_library` 删除 11 张 `library_*` 表，包括文章、批注、进度和旧同步历史。账号、会话、设备、会员、审计、AI 额度及通知版本继续使用原记录。API 正常启动不会自行删表。

用原账号登录新版客户端，第一次应看到空库。在一台设备上保存一篇新文章，另一台设备登录同一账号后应能读到它，重启后仍在。客户端不读取旧设备库或补传旧队列；用户仍可在设置里主动导入本地 ZIP。旧内容 API 已下线。

**备份与回滚：**需要保留切换前回滚点时，先停旧服务，备份 `/var/lib/folinel/`、配置、原发布版本、systemd 单元和 Caddy 配置。新版删表后，单独回退程序不能恢复旧内容。恢复旧版本须还原同一停服点的账号库和配置；切换后新增的内容只在 Turso 和新版客户端中。新版之间换机或回滚时，同时停 `folinel.service` 和 `folinel-turso.service`，成套备份或恢复两个数据目录及匹配的配置和发布版本。

### 日后更新

在服务器源码仓库根目录执行：

```bash
git pull --ff-only && bash deploy/systemd.sh existing
```

仅修改 `/etc/folinel/api.env` 时，执行 `systemctl restart folinel`。以后换域名时，同步修改 Caddy 站点名、`www` 跳转目标、上面两项认证配置和客户端 API 地址；管理界面使用相对路径，无需为换域名重新构建。Caddy 配置有变更时，校验后重载。
