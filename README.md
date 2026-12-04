# Folinel API 部署

适用于使用 systemd 的 Debian / Ubuntu 单机服务器。以下命令用 root 执行。Folinel 以独立用户 `folinel` 运行，一个进程使用一个本地 SQLite 数据库。

## 1. 准备源码和配置

已有克隆，在仓库根目录执行 `git pull --ff-only`。新服务器执行以下命令。若已安装项目使用的 Bun 1.4.4，可跳过安装 Bun 的两行。

```bash
apt-get update && apt-get install -y git curl unzip openssl iproute2 util-linux ca-certificates
curl -fsSL https://bun.com/install | bash -s 'bun-v1.4.4'
export PATH="$HOME/.bun/bin:$PATH"
git clone https://github.com/kitayama-sugi/folinel-server.git
cd folinel-server
```

```bash
bash deploy/systemd.sh config
nano /etc/folinel/api.env
```

首次配置优先沿用当前项目的 `apps/api/.env`，全新安装会生成认证密钥。以后 `config` 保留已有配置。确认以下值，首次接管和搬家时保留原 `BETTER_AUTH_SECRET`。

| 配置 | 部署值 |
| --- | --- |
| `BETTER_AUTH_URL` | 真实公网地址，例如 `https://api.example.com` |
| `SQLITE_DATABASE_PATH` | `/var/lib/folinel/folinel.sqlite` |
| `SMTP_PASSWORD` | 使用 Resend 时填自己的 API Key，发件域须已验证 |
| `SMTP_FROM` | `noreply@whispera.ink` |
| `API_HOST` / `API_PORT` | `127.0.0.1` / `8787` |
| `SYNC_STREAM_MAX_CONNECTIONS` | 默认 `256`；须按目标负载验证后再调大，范围 1–4096 |

## 2. 选择一种启动方式

**当前已上线或已迁入数据库。** 如果 API 还在 SSH 前台运行，先在原终端按 `Ctrl+C` 停止它。确认配置指向原库，然后执行：

```bash
bash deploy/systemd.sh existing
```

**首次部署全新空库。** 确认要创建新库后执行：

```bash
bash deploy/systemd.sh new
```

脚本从当前 Git 提交安装 API 的生产依赖，按所选模式执行 SQLite 初始化或停服迁移，再设置服务开机自启和异常退出后重启。成功时会输出本机健康检查结果。部署源码可以放在 `/root`，实际运行目录是 `/opt/folinel/current/apps/api`。

```bash
systemctl status folinel --no-pager
journalctl -u folinel -n 50 --no-pager
curl -fsS http://127.0.0.1:8787/health
```

## 3. 公网 HTTPS

已有可用的 Caddy 站点可以直接验证公网 `/health`。新服务器把域名 A / AAAA 记录指向新 IP，并放通 TCP 80、443。安装 Caddy 后，在 `/etc/caddy/Caddyfile` 中加入站点，替换示例域名。Caddy 会签发和续期证书。[Caddy 安装](https://caddyserver.com/docs/install) · [HTTPS 反向代理](https://caddyserver.com/docs/quick-starts/reverse-proxy)

```caddyfile
api.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

```bash
caddy validate --config /etc/caddy/Caddyfile && systemctl enable --now caddy && systemctl reload caddy
curl -fsS https://api.example.com/health
```

预期返回 `{"data":{"status":"ok"}}`。

## 更新和换机

**更新代码**时，在仓库根目录执行以下命令。仅修改了 `/etc/folinel/api.env` 时，执行 `systemctl restart folinel` 即可。

```bash
git pull --ff-only && bash deploy/systemd.sh existing
```

**换机保留数据**时，先在新服务器完成第 1 步。在旧机执行 `systemctl stop folinel`，确认所有使用该 SQLite 的进程已退出，再把整个 `/var/lib/folinel/` 目录（含仍存在的 WAL 等旁文件）和 `/etc/folinel/api.env` 通过 SSH 传到新机相同位置。首次从手动部署搬家，配置来源为旧项目的 `apps/api/.env`。只向尚无业务库的新机复制，切换期间保持旧机停写。

新机运行 `bash deploy/systemd.sh config` 修正导入配置的权限，再执行 `bash deploy/systemd.sh existing`。本机健康检查通过后，切换 DNS 并通过 HTTPS 验证 `/health` 和原账号的内容库。

[API 文档与开发入口](docs/README.md)
