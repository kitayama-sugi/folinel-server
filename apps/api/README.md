# @folinel/api

当前全部 API 使用 **SQLite／Drizzle**，通过共享事务队列访问本地文件。支持单机单实例；同账号 SSE 由提交后的进程内信号唤醒，并从 SQLite 读取持久版本。旧 PostgreSQL 数据保留，旧 schema／迁移／专用测试归档到 `docs/legacy/postgres/`。 [完整迁移与验证](../../docs/api-sqlite-complete.md)

Folinel 的 Elysia 2 RC API，通过 Bun 在自管服务器运行。已接入 Better Auth 的 SQLite/Drizzle 存储、Bearer 插件及邮箱验证码注册；申请只发码，确认时保存本次密码并直接建立会话，不使用流程 ID。

## 命令

```bash
bun run dev              # Bun 本地运行，默认 127.0.0.1:8787
bun run typecheck
bun run lint
bun run test             # Vitest 在 Bun/Node 环境执行
bun run api:generate     # 本地用官方插件生成 OpenAPI
bun run db:migrate       # 停服后显式升级已有 SQLite 业务库
bun run db:generate      # 根据 Drizzle schema 生成迁移
bun run db:init          # 显式创建 SQLITE_DATABASE_PATH 指向的全新文件（拒绝覆盖）
bun run admin:init       # 交互式初始化首个超级管理员
```

配置 `SQLITE_DATABASE_PATH`（本地文件绝对路径）、`BETTER_AUTH_SECRET`（至少 32 个字符）、`BETTER_AUTH_URL` 和 SMTP 变量。环境变量示例见 [.env.example](.env.example)。SMTP 发件地址固定为 `noreply@whispera.ink`，587 端口使用 STARTTLS 并校验证书。在线 API 文档默认关闭；本地在 `.env` 中设 `API_DOCS_ENABLED=true` 后重启 API，即可访问 `http://127.0.0.1:8787/docs`（交互文档）和 `/docs/json`（OpenAPI JSON）。设回 `false` 或删除该变量并重启即可关闭。

## 当前接口

个人内容库支持文件夹、标签、文章与正文、划线／想法和阅读位置，接入说明见[内容库写入、快照和增量同步](../../docs/api-library.md)。

- `GET /health`：返回 `{ "data": { "status": "ok" } }`。
- `POST /api/v1/auth/register` 接收 `{ email, password }`，只校验并丢弃密码，不创建用户或会话。允许注册时生成六位 OTP 并显式等待 SMTP，返回 `{ data: { expiresAt, resendAfter: 60 } }`；发送失败返回 503 并回滚新码。申请、重发和确认都执行[禁用邮箱域名规则](../../docs/api-registration-domains.md)。
- `POST /api/v1/auth/verify-registration` 提交 `{ email, otp, password }`（密码由客户端暂存在内存），验证后才保存本次密码；账号、OTP 消费、密码、会话和审计同事务提交，返回 `{ data: { token, user } }` 并直接登录，token 与 `set-auth-token` 一致，不返回 Cookie。已验证邮箱不能借此覆盖密码，存量未验证普通账号清除旧不可信凭据和会话，内部 ID 不变。 [契约与测试](../../docs/api-registration-password.md)
- `POST /api/v1/auth/resend` 只提交 `{ email }`，与申请复用资格、域名和发送间隔，不保存密码或建立会话。同邮箱重发轮换 OTP，失败恢复旧码与错误次数。
- `POST /api/v1/auth/password-reset/request` 无需登录，正文 `{ email }`；只给已有、已验证且未停用的三角色账号发码，已有禁用域名不拦截。未知邮箱为 404，未验证／停用为不同的 403；成功返回 `{ data: { expiresAt, resendAfter: 60 } }`，同一入口重发，SMTP 失败为脱敏 503 并恢复旧 OTP／间隔。申请不改变密码、账号或会话，不发放 token。 [申请与测试](../../docs/api-password-reset-request.md)
- `POST /api/v1/auth/password-reset/confirm` 无需登录，正文 `{ email, otp, password }`；确认时重新检查资格，五次 OTP 错误耗尽，密码 8–128 且不能等效。成功 `{ data: { reset: true } }`，密码、OTP 消费、全部旧会话撤销和成功审计同事务，不自动登录；之后用新密码登录。其它身份状态、用途 OTP 和发送间隔不变，原生绕过入口仍关闭。 [确认与验证](../../docs/api-password-reset-confirm.md)
- `/api/auth/sign-in/email`、`get-session`、`sign-out`：Better Auth 原生登录、会话和退出接口。
- 密码登录及注册确认已接入设备绑定：免费 1 台、有效 Pro／Lifetime 不限，Max 暂不纳入设备权益；可选 `X-Device-Token`，成功提交后返回 `Set-Device-Token`。超限拒绝新设备，同设备重登替换旧会话，旧未绑定会话需重登；新增 `0007`／`0008` 显式迁移。部署前需安排客户端保存设备凭据。 [契约、边界与验证](../../docs/api-device-management.md)
- `POST /api/v1/account/email-change/request`：以最近 15 分钟内登录的 Bearer 申请更换自己的邮箱，正文 `{ newEmail }`；检查域名规则与占用，显式等待 SMTP，返回 `{ data: { newEmail, expiresAt } }`，不返回申请 ID。哈希 OTP、发送间隔和审计原子提交，失败恢复旧记录，原邮箱与会话不变。通过下面的确认接口变更，不开放原生入口或新增迁移。 [流程与边界](../../docs/api-email-change.md)
- `POST /api/v1/account/email-change/confirm`：提交 `{ newEmail, otp }`，由库关联当前内部用户 ID、目标邮箱和 OTP，不使用流程 ID、旧邮箱快照或终态状态机。成功返回 `{ data: { id, email, emailVerified: true } }`；邮箱、OTP 消费、其他会话撤销和审计同事务，只保留当前会话，内部 ID／角色／密码不变。第五次错误保存库计数并拒绝继续验证；不同目标的未过期 OTP 各自有效，不能混用。发送间隔不因确认而改变。 [确认与验证](../../docs/api-email-change-confirm.md)
- `PATCH /api/v1/account/password`：当前 Bearer 提交 `{ currentPassword, newPassword }`；三角色已验证、未停用且非代登录的账号只改自己，不要求近期登录。成功返回 `{ data: { changed: true } }`，原 Bearer 不变，其它会话撤销，密码／撤销／审计原子提交。错误当前密码为 400，新旧等效或无密码凭据为 409，不提供代设密码入口。公开密码登录同用户行锁保护，原生成功／错误契约和白名单保持。 [行为与验证](../../docs/api-password-change.md)
- `GET /api/v1/account/sessions`、`DELETE /api/v1/account/sessions/:sessionId`、`POST /api/v1/account/sessions/revoke-others`：三角色仅有效 Bearer 即可管理自己会话，不要求近期登录或密码，禁止停用／代登录。列表只返回 ID、创建／到期时间、当前标记和 IP／User-Agent 线索，不返回 token；单条可以撤销当前，批量保留原 Bearer，撤销与审计同事务。 [会话契约](../../docs/api-session-management.md)
- `GET /api/v1/account/devices`、`DELETE /api/v1/account/devices/:deviceId`：三角色仅有效、已绑定的原 Bearer 管理自己的有效安装。列表固定 ID、登记／最近成功登录时间和当前标记，完整去重且不返回秘密／哈希或目标 token；按 UUID 撤销同设备全部会话与过期残留，可以退出当前。保留登记记录，撤销和审计同事务；未知／他人／无有效设备统一 404，不增加后台权限或新迁移。 [本人设备契约](../../docs/api-device-sessions.md)
- `POST`／`GET /api/v1/account/sync-notifications`：本人客户端云端上传后无正文报告变化，其他设备比较已完成同步的位置；每账号只存一行最新 bigint 通知版本，JSON 用十进制字符串。沿用身份／设备授权，不改变会员或保存对象／正文，发布有事务锁、查询业务只读。`0009`／`0010` 需显式迁移，通知不是上传证明或同步完成。 [持久版本契约](../../docs/api-sync-notifications.md)
- `GET /api/v1/account/sync-notifications/stream`：原有效绑定 Bearer 的本人 SSE，连接／重连总发最新状态，原发布事务提交后唤醒。每 app 共享一条 LISTEN 和最大一连接的短查询池，持续身份／设备检查、配额／期限／取消／故障清理；不保存已读／完成位置，不增加后台权限或会员权益。 [实时契约与验证](../../docs/api-sync-notification-stream.md)
- `GET /api/v1/account/memberships`、`POST /api/v1/account/memberships/redeem`：本人只读查询／核销；Pro／Max 各自叠加固定 24 小时天数，Lifetime 永久且可共存，首次赠点不过期。同码本人重试幂等，已买断不能消费另一张买断码；核销、会员、一次赠点与成功审计同事务，不改变角色、密码或会话。 [会员契约](../../docs/api-memberships.md)
- 项目 JSON 解析失败返回固定格式 400，请求校验失败返回 422；未知路径和未注册方法返回 404，响应校验失败及未知异常返回脱敏的 500。
- `GET /api/admin/v1/me`：通过 Bearer 会话和管理权限检查后，返回当前管理账号的 ID 和角色。
- `GET /api/admin/v1/users?limit=20&offset=0`：管理员仅普通目标，超管可只读查三角色；五字段和分页契约保留，新增 `role`、`emailVerified`、`banned`、`createdFrom`、`createdTo` 和 `keyword`。全部条件同时满足，关键词为姓名或邮箱的字面包含，邮箱精确匹配保持；授权范围同时约束本页与 total，同一只读快照，不转发任意操作符或排序。 [完整行为与验证](../../docs/api-user-management.md)
- `GET /api/admin/v1/users/:userId`：获准目标的只读十一字段详情；不返回凭据、token 或正文。管理员仅普通目标，超管保持三角色只读；停用理由仅此授权详情可读，原生用户输出隐藏理由，不开放编辑／删除。 [详情](../../docs/api-user-management.md#详情只读)
- `PATCH /api/admin/v1/users/:userId/status`：停用提交 `{ banned: true, reason }`，恢复提交 `{ banned: false }`；理由必填，只手动恢复，保护自己及任何超管。管理员仅普通目标，超管可普通／管理员；状态、全部会话清理和审计同事务，恢复不改变凭据／角色／验证状态或复活旧 Bearer。 [停用／恢复](../../docs/api-user-management.md#停用恢复)
- `GET`／`DELETE /api/admin/v1/users/:userId/sessions`、`DELETE /api/admin/v1/users/:userId/sessions/:sessionId`：获准目标的列表／清空／单条撤销。管理员仅普通目标，超管仅普通／管理员；自己及超管使用本人接口，不能跨目标会话 ID。列表不返回 token，撤销与审计同事务；零条清空幂等成功。 [会话管理](../../docs/api-session-management.md)
- `GET /api/admin/v1/users/:userId/memberships`：管理员仅普通目标、超管只读三角色，返回三项独立方案及一次赠点总额；没有人工修改会员／点数接口。
- `POST`／`GET /api/admin/v1/redemption-codes`、`GET /api/admin/v1/redemption-codes/:codeId`、`PATCH /api/admin/v1/redemption-codes/:codeId/status`：仅超管生成／查询／停用。原文仅生成成功时返回，后续只读元数据无原文／哈希；停用与审计同事务，重复停用幂等，已用码不能停用或恢复。 [规则、迁移与验证](../../docs/api-memberships.md)
- `GET /api/admin/v1/blocked-email-domains`：仅超级管理员可查询禁用邮箱域名，按域名升序返回 `{ data: [{ domain }] }`。
- `POST /api/admin/v1/blocked-email-domains`：仅超级管理员可新增规则，正文 `{ domain }`，返回 `201 { data: { domain } }`；重复返回 409，规则与成功审计在同一事务提交。SQLite 初始化会应用当前全部迁移和三条初始域名配置。 [行为与验证](../../docs/api-registration-domains.md#管理端新增禁用规则)
- `DELETE /api/admin/v1/blocked-email-domains/:domain`：仅超级管理员可逐条删除精确匹配的规则，无正文，返回 `200 { data: { domain } }`；不存在或重复删除返回 404，不重复记审计。删除审计失败恢复规则，保留独立子域名规则和历史审计；本步没有新迁移。 [行为与验证](../../docs/api-registration-domains.md#管理端删除禁用规则)
- `PATCH /api/admin/v1/users/:userId/role`：仅超级管理员可任免管理员，正文角色只接受 `admin`／`user`，返回 `200 { data: { id, role } }`。任命普通用户要求已验证、未停用；撤销允许停用／未验证管理员，但不恢复状态。保护自己及超级管理员目标，角色与审计同事务提交；重复任命或目标已不是管理员返回 409。撤销后旧会话的新管理请求返回 403，不强制退出普通会话。复用 SQLite 当前业务结构。 [任命](../../docs/api-admin-appointment.md) · [撤销与验证](../../docs/api-admin-revocation.md)

项目接口契约见 [OpenAPI](../../docs/api/openapi.json)。Better Auth 原生接口只开放密码登录、获取会话和退出，4xx 遵循配置后的库契约，未知错误／裸 5xx 由项目脱敏边界处理；原生邮箱验证、注册、OTP 登录、用户管理和会话撤销入口及设置／重置密码均关闭。客户端需改用项目接口，不保留旧流程兼容层。首次使用显式 `db:init` 创建全新库；启动时只检查结构版本，不自动建表或迁移。只实现当前获准 API；不改客户端，不接支付、云端访问／实际客户端同步、AI 消费及未确定的其他 Pro／Max 权益。

历史 PostgreSQL 各步骤的契约和测试记录保留在功能文档中；当前结果以 [SQLite 全量迁移](../../docs/api-sqlite-complete.md) 为准。SQLite 文件、WAL 与 SHM 文件不能放在普通网络共享目录中；SMTP 等待期间占用写事务，排队有界，真实部署吞吐与反向代理仍需验收。

## 初始化管理账号

在 workspace 根目录或 API 目录的交互式终端运行 `bun run admin:init`。先确认目标数据库，再输入邮箱和两次掩码密码；创建新账号，不提升已有账号，存在超级管理员时拒绝重复执行。命令不发送邮件或创建会话，也不自动迁移。 [详细说明](../../docs/admin-bootstrap.md)
