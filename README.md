# Folinel Server

Folinel 为阅读客户端提供账号、设备登录、会员兑换，以及文章、批注和阅读进度的跨设备同步。一个 Git 版本同时发布 Bun / Elysia API 和 React 管理后台。API 使用本地 SQLite，Caddy 提供 HTTPS 和静态文件服务。

## 部署

适用于使用 systemd 的 Debian / Ubuntu 单机服务器。以下命令以 `root` 执行。四个域名可以指向同一台服务器，公网只需为 Web 流量放通 TCP 80、443：

| 地址 | 用途 |
| --- | --- |
| `whispera.ink` | 官网；静态文件单独放在 `/srv/folinel/site/`。兼容旧客户端的 `/api/*` 和 `/health`。 |
| `www.whispera.ink` | 永久跳转到不带 `www` 的官网，保留路径和查询参数。 |
| `admin.whispera.ink` | 管理后台；浏览器同源访问 `/api/*`，由 Caddy 转给 API。 |
| `api.whispera.ink` | 客户端 API；健康检查为 `/health`。 |

### 1. 安装依赖并获取源码

```bash
apt-get update
apt-get install -y ca-certificates curl git unzip openssl iproute2 util-linux nano caddy python3
curl -fsSL https://bun.com/install | bash -s 'bun-v1.4.4'
export PATH="$HOME/.bun/bin:$PATH"
git clone https://github.com/kitayama-sugi/folinel-server.git
cd folinel-server
```

### 2. 配置并发布 API 和管理后台

**重装后要恢复旧账号和文章**：先将停服备份的整个 `/var/lib/folinel/`（含 SQLite 旁文件）和 `/etc/folinel/api.env` 还原到相同位置。Git 仓库不包含这些数据。还原完成后，或全新安装时，执行：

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
| 首次部署，创建空库 | `bash deploy/systemd.sh new` |
| 已恢复旧库或升级现有服务，停服迁移 | `bash deploy/systemd.sh existing` |

执行 `curl -fsS http://127.0.0.1:8787/health`，预期返回 `{"data":{"status":"ok"}}`。

新库需要首个超级管理员时，在服务器交互终端执行以下命令，按提示核对数据库并设置邮箱和密码：

```bash
(cd /opt/folinel/current/apps/api && runuser -u folinel -- ../../bun --env-file=/etc/folinel/api.env scripts/init-super-admin.ts)
```

### 3. 开启公网 HTTPS

将仓库的[四域名 Caddy 配置](deploy/Caddyfile)安装为单独文件：

```bash
install -m 0644 deploy/Caddyfile /etc/caddy/folinel.caddy
```

在 `/etc/caddy/Caddyfile` 顶层加入一行 `import /etc/caddy/folinel.caddy`。已有同名站点时先合并，保留其他站点。若 Cloudflare 已为 `www` 配置重定向，可从安装副本移除 `www` 站点块，交给 Cloudflare 处理。官网内容独立发布；目录中还没有 `index.html` 时官网首页返回 404，管理后台和 API 可以先使用。

```bash
caddy validate --config /etc/caddy/Caddyfile && systemctl enable --now caddy && systemctl reload caddy
curl -fsS https://api.whispera.ink/health
curl -fsSI https://admin.whispera.ink/
```

API 应返回相同的 `ok`，管理后台应返回 HTTP 200；用浏览器打开 `https://admin.whispera.ink` 登录。使用 Cloudflare 代理时，源站证书有效后采用 **Full (strict)**。本机检查失败可用 `journalctl -u folinel -n 50 --no-pager` 查看日志。

首次部署后，在仓库根目录运行 `bash deploy/install-maintenance.sh` 可启用旧发布目录清理，并设置系统 journald 的日志保留上限。

### 日后更新

在服务器源码仓库根目录执行：

```bash
git pull --ff-only && bash deploy/systemd.sh existing
```

仅修改 `/etc/folinel/api.env` 时，执行 `systemctl restart folinel`。以后换域名时，同步修改 Caddy 站点名、`www` 跳转目标、上面两项认证配置和客户端 API 地址；管理界面使用相对路径，无需为换域名重新构建。Caddy 配置有变更时，校验后重载。
