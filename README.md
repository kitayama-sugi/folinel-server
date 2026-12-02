# folinel-server

SQLite 全量迁移已接入：注册／登录、账户与后台管理、会员／兑换码、审计查询、同步持久版本和 SSE 均使用本地 SQLite。原 PostgreSQL 数据保留，旧实现及迁移归档到 `docs/legacy/postgres/`。运行配置与边界见 [全量迁移说明](docs/api-sqlite-complete.md)。

Folinel 的 Bun workspace。API 使用 Elysia 2 RC，在自管服务器上通过 Bun 运行；不维护旧 Express 接口兼容层。

- `apps/api`：Elysia 2 RC + Bun HTTP server，提供存活检查、邮箱验证码注册、Bearer 会话、已登录改密码、找回密码申请／确认、域名配置、管理员任免、用户停用／恢复、只读详情／组合筛选、本人及后台会话管理、更换邮箱申请／确认、会员／兑换码／一次赠点、登录设备绑定／数量限制、本人设备列表／按设备退出，以及同步变更信号的持久版本上报／查询与 SSE 实时通道。
- `apps/admin`：React + Vite + shadcn/ui。
- `docs`：当前步骤、API 契约与学习说明；旧技术文档在 `docs/legacy/`。

使用 Bun **1.4.4**、Node.js **24.15+**。API 由 Bun 运行。

## 当前运行方式

```bash
bun install --frozen-lockfile
# 首次配置 apps/api/.env 中的 SQLITE_DATABASE_PATH（本地绝对路径）。
# 文件父目录须存在；仅在文件尚不存在时执行：
bun run --cwd apps/api db:init
bun run dev
```

已有 SQLite 文件在 API 停止时执行 `bun run --cwd apps/api db:migrate`，然后启动服务。[内容库 API 与客户端接入](docs/api-library.md)

访问 `http://127.0.0.1:8787/health`，返回 `{ "data": { "status": "ok" } }`。数据库使用 SQLite，首次须显式初始化全新文件；配置和初始化说明见 [API README](apps/api/README.md)。

按顺序阅读：

1. `apps/api/src/app.ts`：路由、响应校验及统一错误处理。
2. `apps/api/src/index.ts`：Bun 服务器入口。
3. `apps/api/tests/health.test.ts`：API 行为测试。

OpenAPI 契约见 [API 文档](docs/api/README.md)。首个超级管理员在交互式终端运行 `bun run admin:init` 创建，详情见[初始化说明](docs/admin-bootstrap.md)。

```bash
bun run typecheck
bun run lint
bun run test
bun run api:generate
bun run build
```

`test` 运行 API 测试。`build` 运行类型检查并构建管理后台。`bun run dev:admin` 可单独启动管理后台。

## 当前能力与后续目标

- 邮箱注册登录、三角色、管理员任免及只读用户列表已接入，配置／角色变更已有事务审计。注册申请只发码，客户端在内存暂存密码，确认时提交邮箱、OTP 和密码；成功才原子保存本次密码、建立会话并记录审计，旧未验证账号不能继续使用不可信的首次密码。更换邮箱先申请再确认，成功才原子修改邮箱、撤销其他会话及记录审计，只保留当前会话。两类流程均不使用客户端流程 ID 或终态状态机。 [注册契约与边界](docs/api-registration-password.md)
- 找回密码已有申请／确认两步：三角色已有、已验证且未停用账号适用，未知邮箱明确 404、未验证／停用明确 403，已有禁用域名不拦截。申请不改变账号；确认提交 `{ email, otp, password }`，密码、OTP 消费、全部旧会话撤销和成功审计同事务，不自动登录。五次 OTP 错误耗尽，新密码 8–128 且不能与旧密码等效。 [申请](docs/api-password-reset-request.md) · [确认契约与验证](docs/api-password-reset-confirm.md)
- 四类账号管理 API 已全部完成：已登录改密码、停用／恢复、详情／组合筛选、本人及后台会话列表／主动撤销。管理员仅普通目标，域名和任免仍仅超管；写操作与成功审计同事务，列表不返回 token。补齐找回确认时 1091 项回归通过，仅实现 API，客户端接入另行安排。 [改密码](docs/api-password-change.md) · [用户管理](docs/api-user-management.md) · [会话管理](docs/api-session-management.md)
- 账号与用户管理的已完成、剩余和待确认子功能见[模块清单](docs/remaining-work.md#当前大模块账号与用户管理)；不把清单当作一次性实现授权。后续按需确认更多用户管理、平台登录及客户端接入；会员实际权益、设备和归档分别作为独立模块。内容库存储方向已于 2026-12-02 更新。
- 会员／兑换码核心 API 已完成，当步 1241 项完整回归通过：Pro／Max 独立计时、同类固定天数叠加，Lifetime 永久且可共存；买断一次赠点、全局单次码与本人幂等、超管造码／查询／停用、后台会员只读及事务审计。新迁移 `0005`／`0006` 仅在隔离库应用，业务库需开发者显式迁移；设备规则由后续模块独立实现，同步、其他 Pro／Max 具体权益和 AI 消费仍未落地。 [完整边界、流程与验证](docs/api-memberships.md)
- 个人内容库已支持文件夹、标签、文章、批注和阅读位置。手机写入 SQLite 后，服务端通过 SSE 唤醒同账号在线设备，客户端从已应用版本补拉。集成流程见[内容库 API](docs/api-library.md)，本地模型见[Flutter 字段对照](docs/api-library-sync-fields.md)。
- 登录设备绑定／数量限制已接入密码登录和注册自动登录：免费 1 台、有效 Pro／Lifetime 不限，Max 暂不纳入设备权益且保留原实现／数据。超限拒绝新设备，同设备新会话替换旧会话，到期检查缩减；`0007`／`0008` 需显式迁移。客户端保存设备响应头和实际接入另行安排，不声称硬件身份保证。 [设备流程、迁移与验证](docs/api-device-management.md)
- 本人设备列表及按设备退出已接入 `GET /api/v1/account/devices`／`DELETE /api/v1/account/devices/:deviceId`：四字段有效安装列表，按 UUID 完整撤销会话及原子审计，可退出当前；保留登记和凭据，不增加后台权限。复用已有迁移，不改客户端。 [契约与验证](docs/api-device-sessions.md)
- 同步通知服务端已分步完成本人 `POST`／`GET /api/v1/account/sync-notifications` 和 `GET /api/v1/account/sync-notifications/stream`：上传后报告、单账号最新版本、提交后唤醒、重连最新状态与持续鉴权。SSE 本步 1641 项回归通过，隔离环境已收尾／停止；`0009`／`0010` 仍须显式应用到业务库，实际客户端云端同步和真实代理／网络待安排，不保存云凭据／正文，不把接收当上传证明或同步完成。 [持久版本](docs/api-sync-notifications.md) · [SSE 契约与验证](docs/api-sync-notification-stream.md)
- SMTP 已接入；归档和 systemd 管理仍待后续实现，不需要 Docker。
- 阿里云 OSS：长期备份和锁定 WORM 审计归档。前期不实现支付。

真实环境文件保持原处且被 Git 忽略。API 当前使用 PostgreSQL，正在分步迁移至全新 SQLite；密钥不能进入前端 `VITE_*` 变量。

开发流程见 [docs/development.md](docs/development.md)，待办见 [docs/remaining-work.md](docs/remaining-work.md)，协作约定见 [AGENTS.md](AGENTS.md)。默认每次只完成一个可验证步骤；本轮会员／兑换码已获整体连续实现授权，整体交付后停止。
