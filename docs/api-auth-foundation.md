# Better Auth 数据库会话基础

## 目标与范围

API 使用 Better Auth 将身份和会话持久化到 PostgreSQL。Web 管理后台和 Flutter 客户端都选择 Bearer token。注册使用项目入口组合官方 OTP 和密码接口：申请只发码，不保存用户或密码；客户端暂存密码并在确认时提交，验证成功后才在同一事务创建／验证账号、保存本次密码并建立会话。 [注册密码归属修正](api-registration-password.md)

## 实现

- `apps/api/src/auth/config.ts`：Better Auth 配置，使用 PostgreSQL Drizzle adapter、Bearer、Email OTP 和 OpenAPI 插件；保留密码登录，关闭原生密码注册、默认验证发信及验证后自动登录。原生入口和 OpenAPI 只开放密码登录、会话查询和退出；注册由下面的项目接口完成。
- `apps/api/src/db/postgres/client.ts`：共享 PostgreSQL pool 和 Drizzle 客户端；只在服务进程运行时读取 `DATABASE_URL`，不自动迁移。
- `apps/api/src/db/postgres/schema.ts`：Better Auth 的 `user`、`session`、`account`、`verification` 表，以及注册使用的 `blocked_email_domain` 表。
- `apps/api/drizzle/`：Drizzle Kit 根据上述 schema 生成的 SQL 迁移。启动 API 不会应用迁移。
- `apps/api/src/index.ts`：通过 `createApp(authHandler)` 挂载带白名单的认证处理器；原生路径前缀为 `/api/auth`。
- `apps/api/src/routes/auth-registration/`：注册、重发及确认的请求校验、响应和 OpenAPI；不将初始密码作为发码服务的参数。
- `apps/api/src/auth/registration.ts`：事务内锁定同邮箱，检查资格和域名，生成官方 OTP 并显式等待 SMTP；确认复用官方 OTP 登录和 setPassword，核验当前账号、密码和会话后原子写入注册审计。
- `apps/api/src/email/smtp.ts`：Nodemailer SMTP 传输；要求 TLS/STARTTLS 校验服务端证书，错误不写入日志或响应。

## 请求和凭据

客户端向 `POST /api/v1/auth/register` 提交邮箱和密码，服务端只校验并丢弃密码，检查[注册邮箱域名限制](api-registration-domains.md)并显式等待官方 OTP 的邮件发送。成功返回期限及 60 秒重发间隔，SMTP 失败返回固定格式 503 并回滚。重发只需向 `POST /api/v1/auth/resend` 提交邮箱，同邮箱轮换验证码，失败恢复旧记录。

客户端在内存暂存初始密码，再向 `POST /api/v1/auth/verify-registration` 提交邮箱、六位 OTP 和密码。服务端通过官方 signInEmailOTP 证明邮箱，新用户以邮箱 `@` 前的部分作为必填 name（例如 alice）；存量未验证普通账号沿用内部 ID 并清除旧不可信凭据和会话。随后调用官方 setPassword；只有密码、邮箱验证、OTP 消费、会话和注册审计全部提交后才返回 `{ data: { token, user } }`，无需再次登录。`data.token` 是官方 Bearer 插件的签名值，与 `set-auth-token` 一致；后续使用 `Authorization: Bearer <token>`，不返回 Cookie，关闭会话 Cookie 缓存。

已验证账号返回 409，不能借注册覆盖密码；停用或非普通账号不能借此恢复／提权。原生 `/api/auth/email-otp/verify-email` 等入口关闭，旧客户端须切换到项目确认接口，不提供危险兼容层。本步不修改客户端。

配置项：

- `DATABASE_URL`：PostgreSQL 连接字符串。
- `BETTER_AUTH_SECRET`：至少 32 个字符的随机密钥；仅从环境变量读取。
- `BETTER_AUTH_URL`：部署时 Better Auth 对外可见的 API 基础 URL。
- `API_DOCS_ENABLED`：在线 Elysia OpenAPI 文档开关，只接受 `true` 或 `false`；默认 `false`。开启后提供 `/docs` 与 `/docs/json`。
- `SMTP_HOST`、`SMTP_PORT`、`SMTP_SECURE`、`SMTP_USER`、`SMTP_PASSWORD`：SMTP 连接设置。
- `SMTP_FROM`：固定为 `noreply@whispera.ink`。真实发信验证尚未完成。

## 迁移与运行

在 API 工作区生成迁移：

```bash
DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/DATABASE' bun run db:generate
```

审查生成的 SQL 后，由开发者显式对目标数据库应用：

```bash
DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/DATABASE' bun run db:migrate
```

启动 API 还需设置 Better Auth 和 SMTP 环境变量。仓库只提供变量名示例，不保存真实凭据。运行服务不会建表或迁移。OTP 生成、存储、尝试计数和验证由 Better Auth Email OTP 插件处理；Nodemailer 发送失败通过请求隔离的投递标记，由项目注册／重发映射为固定 503。发信失败不创建新用户或密码，新 OTP／发送间隔回滚；已有码和错误次数恢复。SMTP 接受与数据库提交不是分布式事务，提交失败时收到的新码仍可能不可用。真实 SMTP 凭据／投递需开发者另行验证，本步只使用替身或发送前的无网络拒绝。

## 依赖核对

核对日期：2026-11-23。API 使用 Better Auth `1.7.18`，与管理端现有版本一致；`@better-auth/drizzle-adapter` 使用 `1.7.18`，Drizzle ORM 使用 `0.45.2`，Drizzle Kit 使用 `0.31.10`，PostgreSQL 驱动使用 `pg 8.x`。版本以本仓库 lockfile 为准。

依据：

- Better Auth 官方 [Drizzle adapter](https://www.better-auth.com/docs/adapters/drizzle)：支持 `provider: "pg"`，schema 由 Better Auth CLI 生成，再交给 Drizzle Kit 管理迁移。
- Better Auth 官方 [Bearer plugin](https://www.better-auth.com/docs/plugins/bearer)：提供 Bearer token 响应头和 Authorization 请求头支持。
- Better Auth 官方 [Elysia integration](https://www.better-auth.com/docs/integrations/elysia)：通过 `auth.handler` 挂载原生认证处理器。
- Better Auth 官方 [Email OTP plugin](https://www.better-auth.com/docs/plugins/email-otp)：服务端 OTP API、验证码哈希与验证。
- Better Auth 官方 [Open API plugin](https://www.better-auth.com/docs/plugins/open-api)：从当前 Better Auth 实例生成 OpenAPI schema；Elysia 文档只发布路由白名单。
- Nodemailer 官方 [SMTP](https://nodemailer.com/smtp) 与 [message](https://nodemailer.com/message)：SMTP STARTTLS、证书校验和邮件发送。
- Nodemailer `10.3.1`：通过 Resend SMTP 发信；2026-11-26 复核当前安装元数据的许可证为 MIT-0。该库提供成熟 SMTP 协议与 TLS 支持，但不负责注册业务流程；本功能只负责配置、邮件模板和等待发送结果。
- Resend 官方 [SMTP guide](https://resend.com/docs/send-with-smtp)：`smtp.resend.com:587` 使用 STARTTLS，用户名为 `resend`。
- Drizzle 官方 [PostgreSQL guide](https://orm.drizzle.team/docs/get-started-postgresql)：使用 `pg` 与 `drizzle-orm/node-postgres` 连接 PostgreSQL。

Better Auth CLI 首次输出与当前 Drizzle 0.45.2 不兼容的 `postgres-core` 写法；按 PostgreSQL dialect 重新生成后，输出为 `drizzle-orm/pg-core`。2026-11-25 的注册修正复用现有表和迁移，官方密码哈希、OTP 消费及会话读写通过绑定事务的 Drizzle adapter 执行，不把默认注册契约当作完整业务行为。

用户已于 2026-11-25 决定不引入注册／更换邮箱流程 ID。实施前复现了默认注册保留未验证账号首次密码的风险；现改为申请不保存密码、确认成功才设置本次密码，并测试旧密码失效、同邮箱并发、错误次数和失败恢复。官方原生清理有查询上限，项目在邮箱已证明后补充条件清理残留不可信链接／会话；详细能力依据与边界见[注册功能文档](api-registration-password.md)。

## 新迁移基线

`0000_initial_schema.sql` 建立五张表，`0001_seed_blocked_email_domains.sql` 插入初始域名规则，`0002_admin_roles.sql` 加入角色和 Better Auth Admin 插件字段。已应用前两条迁移的开发库可直接运行 `bun run db:migrate`，现有账号默认获得 `user` 角色。若本地 `.env` 仍指向应用过旧注册基线的数据库，先将 `DATABASE_URL` 指向新的空开发库，再运行该命令。 [管理接口鉴权](api-admin-access.md)

新增禁用邮箱域名步骤生成了 `0003_configuration_audit.sql` 和 `0004_server_only_table_access.sql`，分别建立配置审计表和撤销应用表的客户端权限。新增步骤验证时，业务库已应用 `0000`–`0002`，代理只在独立测试库验证新迁移；业务库迁移由开发者确认 `DATABASE_URL` 后显式执行 `bun run --cwd apps/api db:migrate`，保留现有账号和规则，不再次清库。删除步骤直接复用该基线，不新增迁移，也不连接业务库检查开发者后续的迁移状态。 [新增接口](api-registration-domains.md#管理端新增禁用规则) · [删除接口](api-registration-domains.md#管理端删除禁用规则)

后续[管理员任命](api-admin-appointment.md)与[撤销](api-admin-revocation.md)同样复用该基线：`user.role` 存单一当前角色，审计表的文本事件类型与目标字段支持 `user.admin_granted`／`user.admin_revoked` 及内部目标用户 ID。官方角色设置使用绑定事务的认证实例，与审计原子提交；不新增 schema、迁移或会员能力，不通过本接口创建／变更超级管理员。撤销不删除普通会话，管理边界每次读取当前角色，提交后的新请求不再具有管理权限。

### 开发库重建验证（2026-11-24）

用户明确确认旧应用数据无需保留后，删除当前配置库中的五张项目应用表、`user_role` 类型和 `drizzle.__drizzle_migrations`，再通过 `bun run db:migrate` 应用现有三条迁移。未删除数据库本身、Supabase 系统对象或环境文件，未修改迁移源码及 Drizzle 元数据。

重建后只读核对三条迁移的 SQL 哈希和时间戳、角色类型及管理字段；用户、密码凭据、会话和验证码记录均为 0，初始禁用邮箱域名为 3 条。未创建超级管理员，也未发送邮件；下一步由操作者在交互式终端运行 `bun run admin:init`。

### Supabase 项目表访问边界

当前 API 通过服务端 PostgreSQL 连接访问应用表，不使用 Supabase Data API。预检发现旧应用表向 `anon`、`authenticated` 开放读写且未启用 RLS；这存在绕过 API 权限边界的风险，但本步没有验证 Data API 是否开启或历史数据是否曾被访问。

本次重建后仅对五张项目应用表撤销 `PUBLIC`、`anon`、`authenticated`、`service_role` 的全部表权限，并检查这些 Supabase 客户端角色的有效权限为 0；服务端数据库账号仍可访问。Supabase 系统权限和默认授权设置保持原样。依据：[Supabase Data API 安全](https://supabase.com/docs/guides/database/hardening-data-api)。

重建时的权限收紧属于手动数据库操作，`0000`–`0002` 不包含这项保护。后续新增域名步骤已生成并在独立库验证 `0004_server_only_table_access.sql`，涵盖这五张表和新增审计表；业务库需由开发者显式应用。以后新增应用表仍须重新核对授权，不能认为本迁移会自动保护未来的表。
