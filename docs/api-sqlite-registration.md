# SQLite 注册申请与确认迁移

> 后续已完成全量 SQLite 接入，当前生产入口与初始化方式见 [全量迁移](api-sqlite-complete.md)。下文保留本阶段的范围和测试记录。

## 本步范围（2026-12-01）

将现有无流程 ID 的邮箱注册申请、重发、确认搬到 SQLite 存储与共享事务队列。密码登录、账户／后台 API、同步版本／SSE 和生产入口切换另行安排。当前服务仍默认 PostgreSQL；新增 SQLite 注册服务与可注入服务的共用路由，在临时数据库通过 HTTP 契约验证。迁移期间的 PostgreSQL 实现暂留，最终切换时清理，不建立长期双后端框架。

## 依赖核对

复用 Better Auth／官方 Drizzle adapter 1.7.18、Drizzle 0.45.2、@libsql/client 0.18.0、p-queue 10.0.0、rate-limiter-flexible 11.5.0、Nodemailer 10.3.1、Elysia 2.0.0-rc.3；Node 24.22.1 跑 Vitest，Bun 1.4.4 跑实际 HTTP 子进程。无新依赖／迁移，不混入 Elysia v1 插件。

2026-12-01 核对官方 email-otp 与 Drizzle 文档，结合锁定版本 `better-auth/dist/plugins/email-otp/routes.mjs`、内部 adapter 及项目测试：

- `https://www.better-auth.com/docs/plugins/email-otp`：server-only createVerificationOTP 生成并保存哈希，signInEmailOTP 原子消费、错误计数及已验证账号创建，setPassword 使用官方密码哈希。
- `https://www.better-auth.com/docs/adapters/drizzle`：SQLite provider；项目将外层事务传给 adapter，失败回滚和会话绑定由项目补足。
- Elysia v2 官方在线文档本次返回 403，依据安装版本类型／源码及已安装 Elysia 技能核对 `.post(path, options, handler)` 与 `app.handle`，并实际跑 HTTP。

不改回会吞发送异常的 sendVerificationOTP。复用原 OTP 观察、官方结果校验及 SMTP 投递标记。设备秘密复用标准 crypto；免费 1 台、有效 Pro／Lifetime 不限、Max 不提供设备额度；新注册正常只有一台，存量未验证普通账号仍按原规则清理不可信密码与会话。

## 请求和失败行为

三个路径和成功体保持不变：

- `POST /api/v1/auth/register`：email／password 输入校验，服务只收到规范化邮箱；申请不创建用户、不保存密码、不返回凭据。
- `POST /api/v1/auth/resend`：只需 email，60 秒间隔持久保存，重发成功轮换旧码，失败恢复旧码、错误次数及间隔。
- `POST /api/v1/auth/verify-registration`：email／六位 otp／password，可选 X-Device-Token；验证成功返回 `{ data: { token, user } }`，提交后才在 Set-Auth-Token 和 Set-Device-Token 发布凭据。客户端角色／用户 ID／Cookie 不决定目标。

沿用非法参数 422、域名／账号禁止 403、已注册／设备限额 409、错误码 400、五次耗尽 403、过期仍可识别时 410、限流 429、SMTP 失败 503。错误次数由库增加，第五次持久保存；已耗尽记录正确码仍拒绝。预期失败按项目格式，未知库／队列错误交给现有脱敏 500 边界，不输出 SQL、秘密或路径。

## 事务与边界

调用方给同一文件共用的 store；每次申请／确认只排一次队，业务与 Better Auth 使用同一个 tx。SQLite 写事务替代 PostgreSQL 的邮箱 advisory lock／用户行锁，删除 PG 专用 SQL。失败不自动重放，不在发信等待或执行中取消时提前释放槽位。

SQLite 的单写事务期间其他写连接无法像 PostgreSQL 那样提交域名／账号变更；服务仍在发信及确认结束前复核，事务开始前已提交的规则立即生效。不宣称支持多实例部署，跨进程争用返回脱敏失败并保留数据库原子性。

设备绑定在官方会话创建 hook 内执行，用户已通过邮箱证明后才可绑定，只有成功提交才发布秘密。迁移尚未开放 SQLite 原生认证 handler，不能用原生注册／OTP 路由绕过项目约束。

## 核心文件与请求流程

- `src/auth/registration-workflow.ts`：共用邮箱资格、域名限制、持久发送间隔、官方 OTP 验证、密码设置及提交前复核。`registration.ts` 保留 PostgreSQL 的邮箱 advisory lock、行锁与事务查询；`sqlite-registration.ts` 为同一流程提供 SQLite 事务操作。接口只包含注册实际需要的方法，不引入通用仓储或 DI 容器。
- `src/auth/device-policy.ts`：共用设备凭据生成／哈希和会员额度规则；`sqlite-login-devices.ts` 在 SQLite 写事务内绑定设备、清理旧会话、写审计及复核。批量设备 ID 作为单个 JSON 参数交给 `json_each`，避免大量设备突破参数数量限制。
- `src/routes/auth-registration/routes.ts`：三个注册路由共用 schema／响应，接收具体注册服务。现有 `index.ts` 仍选择 PostgreSQL 服务；SQLite HTTP 组合只在隔离测试及 Bun 子进程中启动。
- `src/plugins/error-response.ts`：抽取原 app 的脱敏错误响应，给 app 和独立注册路由共同使用，原状态码、错误码和 no-store 行为不变。

发码请求进入共享队列后，先检查账号与域名，再由 Better Auth 生成哈希 OTP、保存发送间隔并显式等待 SMTP；发信失败回滚，重发时保留此前有效码与错误次数。发码不会保存请求中的密码，也不会创建用户或会话。

确认请求只进入一次队列：验证 OTP → 官方创建／验证用户并绑定设备 → 官方 setPassword 保存本次密码 → 核验原 Bearer、账号、密码及设备 → 写注册与设备审计 → COMMIT → 返回 Bearer 和设备秘密。错误次数按库规则持久增加；业务失败、审计失败及 COMMIT 失败均不返回凭据，成功注册的各项写入同进同退。

同文件需共享一个 store，调用方负责关闭生命周期。保持 SMTP 等待在写事务中，是为了沿用投递失败时恢复旧码的行为；SQLite 同时只有一个写事务，因此慢 SMTP 会阻塞后续写请求，队列上限／等待超时提供有限保护，不宣称已验证真实部署吞吐量。

## 同步修正的设备缺陷

超过设备额度时，原 PostgreSQL 的 `activeDeviceIds` 返回了被移除的设备切片，可能让 Pro 到期后保留的最近登录设备再次登录时被误判超限。两种存储现在都返回保留部分 `slice(0, limit)`；新增 PostgreSQL 回归验证最近设备可重登，SQLite 用 110 台设备验证完整清理和保留，不受列表默认分页上限影响。不改变免费／Pro／Lifetime／Max 的既定权益。

## 验证结果（2026-12-01）

- 本步新增 **60 项 SQLite 测试**：46 项注册 HTTP／事务、13 项设备依赖、1 项 Bun 实际 HTTP；累计 **213 项 SQLite 专项通过**。
- 覆盖规范化邮箱、禁用域名、三角色／停用限制、五次耗尽及重开后保留、SMTP 失败／投递标记、重发回滚、并发确认／错误计数／申请、超过 100 条旧凭据和会话清理、设备归属及复用、非法原生入口、队列满／等待超时、密码保存异常、审计失败、提交失败和提交前到期。
- Bun 使用本地 HTTP 和 SMTP 替身，验证失败回滚、并发确认只有一次成功、绑定会话与审计；不读取真实环境文件、不发送真实邮件。
- **1153 项常规回归通过**，常规命令跳过 **813 项 PostgreSQL 真实库测试**。另在全新隔离 PostgreSQL 集群分别运行注册 **55 项**与设备 **44 项**，合计 **99 项通过**；其余 714 项 PostgreSQL 真实库测试本步未运行，不记作通过。
- 类型检查、lint、构建、冻结锁文件安装通过；OpenAPI 与本步开始前逐字节一致，两种 schema 重复生成均无差异，无新依赖／迁移。
- PostgreSQL 两个隔离库已删除，临时集群已停止；SQLite 文件、连接及 HTTP 子进程由测试收尾。旧业务库、环境文件及客户端未改动。

在 workspace 根目录复跑当前 SQLite 注册相关测试：

```bash
bun --no-env-file run --cwd apps/api test tests/sqlite-registration.test.ts tests/sqlite-registration-devices.test.ts tests/sqlite-cli.test.ts
```

测试自行创建和清理隔离文件，SQLite 路由组合见 `tests/sqlite-registration.test.ts`，Bun 启动／关闭示例见 `tests/fixtures/sqlite-registration-http.ts`。本步没有新增生产启动命令，`bun run dev` 仍连接 PostgreSQL。

## 模块进度与剩余

SQLite 基础、事务队列、业务表及注册申请／重发／确认已完成；本步只迁移了注册所需的设备和审计写入，没有把账户／后台设备管理一并接入。下一小步为密码登录与会话查询／退出迁移；其它账户、管理、会员、审计查询、同步／SSE、完整业务回归与最终切换仍待分别确认和验证。旧 PostgreSQL 数据保留。
