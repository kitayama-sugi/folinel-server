# API 目录与领域边界

本文定义 API 模块的位置和职责边界。领域目录随对应功能创建。

## 目标目录

```text
apps/api/src/
├── app.ts                    # 组合插件和路由，统一错误边界
├── index.ts                  # Bun 服务器入口
├── routes/
│   ├── system/               # 健康检查和服务级接口
│   ├── users/                # 用户资料、登录方式和账户状态
│   ├── account/              # 当前账号的资料、会话、设备与同步信号入口
│   ├── admin/                # 管理端 HTTP 接口；调用领域服务，不复制业务规则
│   ├── audit/                # 超管只读审计筛选与游标分页
│   ├── redemption-codes/     # 超管码管理与本人核销入口
│   ├── memberships/          # 独立方案状态、期限和一次赠点
│   ├── devices/              # 设备登记、列表、撤销和并发设备限制
│   └── sync-notifications/   # 本人最新变更版本上报／比较与 SSE 实时信号
├── libs/
│   └── error-model.ts        # 共用错误响应结构，保留业务自己的错误码 schema
├── db/
│   ├── postgres/             # 当前业务仍使用的 PostgreSQL 客户端与 schema
│   └── sqlite/               # 认证与业务结构、客户端、初始化及事务队列
└── plugins/                  # Elysia 插件配置及可复用的 HTTP 行为
    └── openapi.ts            # 文档开关、认证文档整理和官方插件配置
```

实际模块可以按需拆成 `index.ts`、`model.ts`、`service.ts`。简单模块可以合并文件；查询复杂后再拆 repository。`model.ts` 存 HTTP schema，不存数据库表定义。现有业务 schema 位于 `db/postgres/`；全新 SQLite 的认证与业务 schema 位于 `db/sqlite/`，迁移目录为 `drizzle-sqlite/`。两者迁移都由 Drizzle 工具生成，当前不建立长期双后端兼容层。

## 领域职责

| 领域 | 负责内容 | 边界 |
| --- | --- | --- |
| users | 用户资料、账户状态、角色关联及认证入口 | 固定 `super_admin`、`admin`、`user` 三种角色；权限由服务端数据库状态决定。 |
| account | 当前账号的敏感资料、会话、设备与同步信号 HTTP 入口 | 主体来自有效会话，不接收操作者 ID 或角色；调用对应领域规则，不扩大后台权限。 |
| audit | 记录关键业务操作、操作者、目标、结果和时间 | 业务服务写审计事件；查询按权限控制；业务接口不可更新或删除事件。运行日志与业务审计分开。 |
| redemption-codes | 超管生成、查询、停用及本人核销 | 128 位随机秘密仅创建时返回，库内只存哈希／末四位；全局单次与本人幂等。核销、会员、买断赠点和审计同事务。 |
| memberships | 独立方案状态、有效期和一次赠点 | Pro／Max 各自从 max(核销时间, 原到期时间) 叠加固定 24 小时天数；Lifetime 永久且可共存，首次一次赠点。角色与权益分离；不实现设备、同步或 AI 消费。 |
| devices | 安装凭据关联、登录限额及本人设备列表／退出 | 免费 1 台、有效 Pro／Lifetime 不限、超限拒绝新设备和到期缩减；登录绑定／认证检查与后续本人列表／按设备退出已分别接入。列表按有效安装去重，退出保留设备登记，不扩张后台权限。设备秘密不能单独作为身份认证，Max 暂不授予设备权益。 |
| sync-notifications | 接收本人客户端变更信号，持久最新版本、比较位置及 SSE 在线唤醒 | 上传成功后主动上报，同账号共享单一同步库；只存一行最新状态，无对象历史／已读确认。SSE 重新认证本人并读最新状态，不访问 WebDAV／S3 或新增会员权益。 |
| admin | 管理后台 HTTP API 和权限边界 | 管理路由负责身份和授权检查后调用领域服务，不自行实现兑换、会员或审计规则。 |

## 关键请求关系

```text
本人兑换请求
  → 当前 Bearer／验证／停用／代登录资格
  → redemption-codes：锁本人／会话，再锁码；本人幂等或核销
  → PostgreSQL 事务：核销码 + 独立 memberships 变更 + 首次赠点 + audit 事件

超管码管理请求
  → 管理权限检查 + 事务内当前操作者／会话复核
  → redemption-codes 生成／只读查询／停用
  → 写操作与成功 audit 同事务；查询不披露秘密

客户端成功上传 WebDAV／S3
  → POST 本人 sync-notifications（只有信号，无正文）
  → PostgreSQL 同账号锁内递增最新通知版本并随提交 NOTIFY
  → 其他客户端 SSE 在线接收最新信号／GET 比较 afterVersion
  → 客户端自行比对／拉取云端，真正完成后保存通知位置
```

设备数量限制属于认证会话规则：设备模块提供设备状态和限制策略，用户认证流程负责在创建会话时执行，不由客户端自行判断。

## 当前落地

`src/auth/options.ts` 集中共用的 Better Auth 配置，PostgreSQL 的 `auth/config.ts` 保留原设备绑定 hook；`auth/sqlite.ts` 提供接受显式会话 hook 的 SQLite 工厂，注册组件已通过独立 HTTP 验证，但生产入口尚未切换。`db/sqlite/client.ts` 只打开已存在文件，`scripts/init-sqlite.ts` 只显式初始化全新空库。`db/sqlite/store.ts` 已提供共享事务队列、等待上限／取消和失败连接恢复；业务只能在回调里使用 tx，不长期缓存连接。当前服务依然使用 PostgreSQL，SQLite 的设备／会员／兑换码／赠点／审计／域名业务表与约束已完成；注册申请／重发／确认及必要设备绑定和审计已迁移；密码登录与其余业务接口、同步版本表和 SSE 迁移仍待后续步骤。 [本步验证与限制](api-sqlite-migration.md)

`src/auth/registration-workflow.ts` 维护注册安全流程，`registration.ts` 与 `sqlite-registration.ts` 仅提供各存储的事务操作；`device-policy.ts` 共用设备规则，`sqlite-login-devices.ts` 接入 SQLite 绑定／清理／审计。`routes/auth-registration/routes.ts` 接收具体注册服务，生产 `index.ts` 仍选择 PostgreSQL。`plugins/error-response.ts` 共用原 app 的脱敏错误边界，避免独立 SQLite 组件返回原始异常。 [注册流程与验证](api-sqlite-registration.md)

`src/libs/error-model.ts` 只组合 `{ error: { code, message } }` 的官方校验 schema，供各路由与管理鉴权插件复用。各业务继续定义状态码、错误码和文案，不建立全局错误注册表；单字面量、联合类型与枚举的既有文档表达保留，错误响应脱敏仍由原 app／认证边界执行。 [统一结构与验证](api-error-model-refactor.md)

`src/app.ts` 集中组合前置检查、错误边界、业务路由与可选认证 handler。`src/plugins/openapi.ts` 保存文档开关、Better Auth 路径白名单／中文说明／字段过滤和官方插件配置；工厂直接返回 `openapi(...)` 并保持根 app 挂载。SSE 路由和附加文档仍由当前 app 生成后传入，不把实时共享资源移入文档模块，不在请求中读取源文件。 [本步拆分与验证](api-openapi-refactor.md)

`src/routes/system/index.ts` 提供 `GET /health`。`src/routes/auth-registration/index.ts` 提供注册发码、重发和确认；`src/auth/registration.ts` 组合官方 OTP 和 setPassword，申请不保存用户／密码，确认全部事务提交后直接返回 Bearer。`src/routes/admin/index.ts` 为 `/api/admin/v1` 管理模块统一检查 Bearer 会话和账号权限，并提供 `GET /api/admin/v1/me`、仅超级管理员可用的 `GET`／`POST /api/admin/v1/blocked-email-domains` 和 `DELETE /api/admin/v1/blocked-email-domains/:domain`。域名规则的查询、新增、删除和注册匹配复用 `src/auth/email-domain-policy.ts`，规范化与校验位于 `src/auth/email-domain-validation.ts`，权限定义位于 `src/auth/permissions.ts`。配置变更在业务事务内追加 `db/postgres/schema.ts` 中的审计表记录，不删除历史审计，尚未创建审计查询路由或独立日志模块。

`PATCH /api/admin/v1/users/:userId/role` 用于超级管理员任命／撤销管理员。路由调用 `src/auth/admin-roles.ts` 的 `changeAdminRole`，服务有序锁定操作者及目标并重新检查资格，分别执行 `user → admin` 或 `admin → user`，拒绝任何超级管理员目标。通过 `src/auth/config.ts` 的 `createTransactionAuth` 复用官方角色设置 API，在同一事务记录 `user.admin_granted`／`user.admin_revoked` 审计。撤销不解除停用、验证邮箱或强制退出普通会话。初始化命令也复用该事务认证辅助函数；不复制角色设置、会话或密码实现，不增加 DI 容器或空模块。

`src/routes/admin/users.ts`／`user-model.ts` 组合列表、详情和状态 PATCH。`src/auth/admin-users.ts` 使用 Drizzle 参数化 AND 条件及姓名 OR 邮箱字面包含，管理员范围在 SQL 中强制普通目标；本页和 total 共用同一条件／REPEATABLE READ／READ ONLY 快照。列表五字段，详情十一字段，不返回凭据或正文。官方单筛选 API 无法覆盖本轮组合条件，故只补最小查询，不先取全量过滤，也不建立通用查询器。 [用户管理契约](api-user-management.md)

`src/plugins/admin-access.ts` 是命名的共享管理权限插件，各独立管理路由显式 use；前置会话实例也禁用自动刷新／过期清理。`src/auth/management-policy.ts` 复用当前 Bearer、具体权限、查看／管理目标范围、同序用户锁及当前会话锁，不信客户端角色。`src/auth/admin-user-status.ts` 组合官方 banUser／unbanUser、全部会话清理及事务审计。`src/auth/config.ts` 的官方用户 update hook 只允许手动恢复，私有 schema 隐藏原生输出的理由；app 文档投影同步隐藏库生成器仍列出的字段。没有新增表或迁移。

`src/routes/account/index.ts` 提供邮箱变更的申请与确认 POST，声明 Bearer 和逐状态契约，原生绕过入口保持关闭。申请服务 `src/auth/email-change-request.ts` 在可写事务中锁定当前用户、重新检查会话及目标邮箱，复用官方 Email OTP 并显式等待 SMTP；不改变原邮箱或返回申请 ID。确认服务 `src/auth/email-change-confirm.ts` 接收新邮箱和 OTP，观察官方原子消费与计数，限制更新目标内部用户 ID，成功才更新邮箱、撤销其他会话并追加审计。仅保留当前会话，失败路径按已核验的错误计数提交或完整回滚区分，不复写 OTP 算法。

共享 `src/auth/email-change-state.ts` 只管理 15 分钟会话资格，删除 version 1 申请元数据、旧邮箱快照及终态状态机。申请仅按用户保留固定值的发送间隔记录，确认不读取它；不同目标 OTP 可各自有效，关联仍由库完成。`readOnlySession` 仅关闭自动会话刷新，不阻止受控身份写入或撤销。verification hook 只轮换同目标旧 OTP，邮件回调继续由请求隔离捕获；没有新 schema、迁移、通用验证器或 DI 容器。 [申请](api-email-change.md) · [确认](api-email-change-confirm.md)

`src/routes/auth-password-reset/` 提供匿名 `POST /api/v1/auth/password-reset/request` 和 `/confirm`。`src/auth/password-reset.ts` 按邮箱锁定并检查已有、已验证且未停用账号，不读取注册域名限制；复用官方找回用途 OTP、显式 SMTP 等待和固定值发送间隔，事务提交后才返回期限。申请不改变账号、密码或会话，不冒认填写邮箱者为审计操作者。注册与找回发码共用 `src/auth/otp-creation.ts`，只核验官方生成的一次已保存哈希／计数／期限，不手写 OTP 算法或建立申请状态机。`src/auth/password-reset-confirm.ts` 复用官方 OTP 重置及全部会话撤销配置，补当前资格、同用户锁、五次错误计数核验、新旧密码等效拒绝和成功审计；全部写入同事务，不自动登录，不改变其它身份状态或用途验证码。 [申请](api-password-reset-request.md) · [确认与验证](api-password-reset-confirm.md)

`src/routes/account/password.ts` 和 `password-model.ts` 在 account 前缀下组合 `PATCH /api/v1/account/password`；服务 `src/auth/password-change.ts` 限定当前会话与 credential，组合官方 changePassword、条件撤销及事务审计。保留原 Bearer，无额外近期登录限制，不复写密码哈希。`src/auth/config.ts` 的公开密码登录也绑定同用户锁／事务，再由官方 handler 完成，成功后核验已存会话，错误响应回滚后返回；白名单及官方共享内存限流保持。 [接口与验证](api-password-change.md)

`src/routes/account/sessions.ts` 和 `src/routes/admin/sessions.ts` 复用 `src/routes/session-model.ts`，调用 `src/auth/session-management.ts` 的六个明确动作。本人只要有效会话，后台仍有目标限制；列表 SQL 只投影有效会话六字段，无默认 100 条上限。单条在事务内解析 ID 归属和 token 后调用官方撤销；后台清空复用官方 API，保留当前的批量使用 adapter 条件删除。全部核验剩余记录并原子审计，原 Bearer 不轮换；会话生成／认证不重写，不建立 DI 容器。 [会话接口与验证](api-session-management.md)

`src/routes/memberships/index.ts` 提供本人及后台只读查询，由 account／admin 父模块挂载；`service.ts` 在 REPEATABLE READ／READ ONLY 快照内读取独立方案和一次赠点，管理员仅普通目标、超管只读三角色。`access.ts` 复用官方认证、当前用户／会话锁和 `rate-limiter-flexible`，只补明确业务资格、保存后不改变账号／会话的核验，不另建认证框架。

`src/routes/redemption-codes/index.ts` 分别挂载超管码管理和本人核销；`model.ts` 为 HTTP 契约，`state.ts` 用 `node:crypto` 生成随机秘密／SHA-256 哈希，并明确投影只读元数据；`service.ts` 负责批次生成、组合筛选、停用与核销。核销持用户及码锁，先写核销记录，再调用会员服务叠加同类固定天数或创建永久会员及唯一赠点，核验结果并同事务写审计。同码本人幂等重读当前结果，买断还需核对首次赠点来源，不自动扩大方案权益。三张业务表与 RLS／客户端权限位于 schema 和官方生成的 `0005`／`0006` 迁移；不修改原生 User，不开放人工改额度／代核销或支付／权益消费。 [行为、迁移与验证](api-memberships.md)

`src/auth/login-devices.ts` 是认证流程实际复用的设备业务规则，不先创建空的 devices 路由。`src/auth/config.ts` 以独有 transaction adapter 关联服务端登录尝试，官方 session 创建前 hook 在密码／OTP 证明后绑定；原生密码登录与注册确认提交前不发布设备秘密或 Bearer。原生会话查询在项目 handler 内检查，`src/plugins/device-access.ts` 在 app 的本人／管理前缀统一前置检查，角色／目标仍由原插件及业务事务复核。前置检查与只读业务快照分开，必要撤销与审计同事务；裸 5xx／未知库错误由项目脱敏边界处理。设备表及 session 的同用户外键来自 `0007`／`0008`，不重写密码／Bearer／OTP，不修改客户端或会员核心方案。 [设备流程与验证](api-device-management.md)

`src/routes/account/devices.ts` 在既有 account 父路由挂载本人 GET／按 UUID DELETE，沿用 account 会话路由的简单文件结构，不为两个入口先创建独立空目录。`src/auth/device-management.ts` 接收明确 Bearer／设备 UUID，列表在只读快照中复用 `readActiveLoginDevices` 的公开投影，退出复用 `management-policy.ts` 用户／会话锁及官方事务 adapter 条件删除，核对完整性、登记记录和非目标当前会话后同事务写成功审计。没有新表、迁移、依赖、后台设备权限、客户端或 DI 容器。 [本人设备契约与流程](api-device-sessions.md)

`src/routes/sync-notifications/index.ts`／`model.ts` 在 account 父路由组合本人无正文 POST 与 GET 比较；`service.ts` 复用官方 Bearer、绑定会话、同序用户／当前会话锁和 `rate-limiter-flexible`，只补每账号最新版本。发布锁后重新认证、原子 upsert 并核验保存及原账号／会话，查询在 REPEATABLE READ／READ ONLY 快照内不创建初始行或保存客户端进度。`sync_notification_state` 与 `0009`／`0010` 只有最新 bigint 版本、服务器时间、RLS／撤权；没有新依赖、事件队列、内容、云端凭据、后台权限或客户端改造。通知位置采用精确十进制字符串，接收信号不代表实际同步完成。 [持久版本行为](api-sync-notifications.md)

`src/routes/sync-notifications/stream.ts` 每 app 创建本人 `/stream` 与独立共享 hub，直接挂在 app 中以保持监听／配额生命周期独立，不建立通用 DI 容器。`stream-hub.ts` 管理原绑定身份的持续检查、最新信号合并、租约／官方内存限流和取消／到期清理；`stream-runtime.ts` 懒创建一条 pg LISTEN 及最大一连接的专用短查询池。`channel.ts` 只提供固定频道和无凭据的账号总线键；原发布事务的 pg_notify 仅 COMMIT 后交付，接收者再次认证并读取权威最新值。原设备策略通过明确 database 参数复用，不扩张后台权限或同步权益；重连总发最新状态，不保存已完成／已读记录。 [SSE 契约、资源与验证](api-sync-notification-stream.md)

`src/routes/audit/index.ts` 由 admin 父路由挂载，只开放超管 GET；`model.ts` 定义筛选、游标和六字段响应。`service.ts` 在只读可重复读事务中复核原 Bearer、当前主体和官方权限，使用参数化查询与完整微秒时间／UUID 游标，最多取 101 条，不做总数查询。`0011` 是官方生成的三个查询索引，不修改现有审计记录、RLS 或客户端表权限。审计写入仍属于原业务事务，本步没有修改／删除／导出入口。 [行为、迁移与验证](api-audit-events.md)
