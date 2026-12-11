# Folinel Server

Folinel 的后端为阅读客户端提供账号、设备登录、会员兑换，以及文章、批注和阅读进度的跨设备同步。API 使用 Bun、Elysia 和本地 SQLite。服务器只部署 API，React 管理界面在管理员自己的电脑上运行。

## 部署

适用于使用 systemd 的 Debian / Ubuntu 单机服务器。以下命令以 `root` 执行。将 API 域名解析到服务器，放通 TCP 80、443；文中的 `api.example.com` 替换为实际域名。

### 1. 安装依赖并获取源码

```bash
apt-get update
apt-get install -y ca-certificates curl git unzip openssl iproute2 util-linux nano caddy python3
curl -fsSL https://bun.com/install | bash -s 'bun-v1.4.4'
export PATH="$HOME/.bun/bin:$PATH"
git clone https://github.com/kitayama-sugi/folinel-server.git
cd folinel-server
```

### 2. 配置并启动 API

**重装后要恢复旧账号和文章**：先将停服备份的整个 `/var/lib/folinel/`（含 SQLite 旁文件）和 `/etc/folinel/api.env` 还原到相同位置。Git 仓库不包含这些数据。还原完成后，或全新安装时，执行：

```bash
bash deploy/systemd.sh config
nano /etc/folinel/api.env
```

`config` 会为全新安装生成 `BETTER_AUTH_SECRET`，已有配置会保留。核对三项：

- `BETTER_AUTH_URL` 填公网地址，例如 `https://api.example.com`。恢复旧库时沿用原 `BETTER_AUTH_SECRET`。
- 邮件默认使用 Resend：`SMTP_PASSWORD` 填 API Key，`SMTP_FROM` 保持 `noreply@whispera.ink`，发件域须已验证。
- `SQLITE_DATABASE_PATH` 须为 `/var/lib/folinel/folinel.sqlite`。API 默认监听 `127.0.0.1:8787`；其余配置见 [环境变量模板](apps/api/.env.example)。

按数据库状态**选一条**命令。脚本会从当前 Git 提交安装依赖、启动 API 并设置开机自启。

| 数据库状态 | 在仓库根目录执行 |
| --- | --- |
| 首次部署，创建空库 | `bash deploy/systemd.sh new` |
| 已恢复旧库或升级现有服务，停服迁移 | `bash deploy/systemd.sh existing` |

执行 `curl -fsS http://127.0.0.1:8787/health`，预期返回 `{"data":{"status":"ok"}}`。

### 3. 开启公网 HTTPS

在 `/etc/caddy/Caddyfile` 加入以下站点。Caddy 自动签发和续期证书，压缩普通 JSON 响应，并让同步通知实时传输。

```caddyfile
api.example.com {
    @apiJson {
        path /api/*
        not path /api/v1/account/sync-notifications/stream
    }
    encode @apiJson gzip {
        minimum_length 512
        match {
            header Content-Type application/json*
        }
    }
    reverse_proxy 127.0.0.1:8787
}
```

```bash
caddy validate --config /etc/caddy/Caddyfile && systemctl enable --now caddy && systemctl reload caddy
curl -fsS https://api.example.com/health
```

公网返回相同的 `ok` 即部署成功。若本机检查失败，可用 `journalctl -u folinel -n 50 --no-pager` 查看服务日志。

首次部署后，在仓库根目录运行 `bash deploy/install-maintenance.sh` 可启用旧发布目录清理，并设置系统 journald 的日志保留上限。

### 日后更新

在服务器源码仓库根目录执行：

```bash
git pull --ff-only && bash deploy/systemd.sh existing
```

仅修改 `/etc/folinel/api.env` 时，执行 `systemctl restart folinel` 即可。
