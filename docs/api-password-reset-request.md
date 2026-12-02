# 找回密码申请发码

## 已确认的目标与边界

2026-11-26 申请小步骤只实现发码，不实现验证／重置密码，不修改客户端。用户随后另行授权并补齐[确认重置](api-password-reset-confirm.md)，本页保留申请阶段的行为与验证记录。只给已存在、邮箱已验证且未停用的账号发送验证码，user／admin／super_admin 都支持。已有账号的禁用邮箱域名不拦截找回密码。

用户选择明确返回账号状态：不存在为 404，未验证或停用为不同的 403。这会公开邮箱是否存在及其状态，不能宣称防账号枚举。SMTP 失败仍为脱敏 503，不隐藏成发码成功。

## 请求与响应

```http
POST /api/v1/auth/password-reset/request
Content-Type: application/json

{ "email": "alice@example.com" }
```

无需登录；只读取 email，原始长度 1–254，去首尾空白并转小写，沿用现有 Zod 邮箱格式。Cookie、Bearer、前端角色／用户 ID、密码或流程 ID 不决定目标身份。不创建用户、密码或会话，不改变验证、角色、停用状态，也不撤销已有会话。

成功返回 200：`{ data: { expiresAt, resendAfter: 60 } }`，只有官方哈希 OTP／发送间隔与 SMTP 接受都成功、事务提交确认后才返回。expiresAt 为保守的十分钟期限；无验证码、用户资料、Cookie 或 token。重发调用同一入口，轮换该邮箱的找回用途 OTP，不另建 resend 入口或申请终态。

| HTTP | 项目错误 |
| --- | --- |
| 400 | INVALID_JSON：正文不是有效 JSON。 |
| 403 | EMAIL_NOT_VERIFIED：已有账号尚未验证；USER_BANNED：账号停用，优先于未验证判断。 |
| 404 | EMAIL_NOT_REGISTERED：规范化邮箱没有对应账号；不自动注册。 |
| 422 | INVALID_REQUEST：邮箱或正文无效，不回显输入。 |
| 429 | RATE_LIMITED：带整数秒 Retry-After。 |
| 503 | EMAIL_DELIVERY_FAILED：SMTP 未确认成功，回滚新 OTP／发送间隔。 |
| 500 | INTERNAL_SERVER_ERROR：库、数据库、生成结果或有效期异常，不回显底层错误。 |

所有项目响应 Cache-Control: no-store。单邮箱每进程 60 秒最多 3 次格式有效的尝试，错误／投递失败也计入；成功发码另有数据库 60 秒间隔，包含 SMTP 耗时。无效格式不消耗点数；资格拒绝不保存验证码或发送间隔。不是跨邮箱防滥用或分布式总流量限制。

## 依赖与官方能力核对（2026-11-26）

沿用 Better Auth／Drizzle adapter 1.7.18、Elysia 2.0.0-rc.3、@elysia/openapi 2.0.0-rc.1、Drizzle ORM 0.45.2、pg 8.23.1、Nodemailer 10.3.1、Zod 4.6.7 和 rate-limiter-flexible 11.5.0；Bun 1.4.4 运行服务，Node.js 24.22.1 运行工具。核对当前安装元数据的 MIT、MIT-0、Apache-2.0 和 ISC 许可证，依赖用途不变，不新增应用依赖、schema 或迁移。

- 官方 requestPasswordResetEmailOTP 使用 forget-password OTP，但不检查验证／停用状态；发信走 runInBackgroundOrAwait，不能用其 success:true 证明 SMTP 成功。原生路径继续关闭，也不使用已弃用的 forgetPasswordEmailOTP。
- 复用官方 server-only createVerificationOTP，type 固定 forget-password。库负责六位随机码、哈希、初始计数及存储；项目检查确已保存，再显式 await Nodemailer，不手写生成／比较／计数或 SMTP。
- 复用官方 verification create hook 轮换同标识记录；仅匹配 server-only virtual: 的 sign-in／forget-password 创建，不影响错误计数恢复路径。已有注册的生成保存核验提取成真实共用辅助函数，不建立通用流程框架。
- 原生 resetPasswordEmailOTP 会将未验证邮箱标为已验证；申请本身不调用或开放它。后续项目确认补了身份状态、用途、错误次数、密码／会话撤销和审计，仍不开放原生重置。确认的独立核对与验证见[确认说明](api-password-reset-confirm.md)，不能仅凭本步生成 OTP 声称其已验证。
- Drizzle／PostgreSQL 事务与同邮箱 advisory lock、已有用户行锁串行化本用途请求；五秒锁等待上限。OTP、固定值发送间隔同事务，核对库返回及确已保存的记录；SMTP 接受不是数据库提交，两者不是分布式事务，提交明确失败可能收到不可用的新码。提交确认时连接断线可能结果不确定，不能承诺所有 500 都表示新码未保存。
- Nodemailer 沿用 noreply@whispera.ink、TLS／强制 STARTTLS、证书校验及关闭日志；增加找回密码模板并抛固定投递错误，不改变注册请求隔离投递标记或更换邮箱模板。
- 本步没有身份已证明的操作者，不把填写邮箱的人冒认为目标用户写入审计；申请不改变账户，成功重置的审计留到确认步骤。现有验证表用于临时 OTP／间隔，不新建申请表、轮次 ID 或终态。

依据：[Email OTP 找回密码](https://www.better-auth.com/docs/plugins/email-otp#reset-password-with-otp) · [Better Auth hooks](https://www.better-auth.com/docs/concepts/hooks) · [Nodemailer SMTP](https://nodemailer.com/smtp) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [PostgreSQL advisory lock](https://www.postgresql.org/docs/18/explicit-locking.html#ADVISORY-LOCKS) · [Elysia 2 路由测试](https://next.elysiajs.com/patterns/unit-test.md)。以锁定源码、类型与项目行为测试为准；不使用 v1 Elysia 插件，数据库核对采用官方文档。

## 请求流程与失败恢复

1. 校验邮箱格式、消耗成熟内存限流点数，按规范化邮箱取得事务级锁。
2. 锁定现有账号并校验规范化、验证及停用状态；异常历史邮箱不静默合并。三角色都可申请，不读取禁用域名规则。
3. 检查数据库发送间隔，调用官方 createVerificationOTP 并核验一次真实创建、哈希／期限／计数，然后保存固定值 cooldown，重新读取并核对 ID、值、创建时间和期限。不把 hook 拒绝／删除记录或篡改创建时间当作成功。
4. 显式等待找回密码 SMTP，再检查账号没有变化及期限，事务提交确认后才返回。提交前失败或数据库明确拒绝提交时回滚本次新码和间隔，恢复旧码、旧计数和旧间隔；用户／凭据／会话／审计不变。提交连接断线的不确定结果与真实投递验收仍属已知边界。
5. 原生发码、检查 OTP、验证、重置密码、管理员设置密码入口仍为白名单外 404；项目确认入口另行实现，不属于申请自身动作。

## 验证与运行

先用三项核心真实库行为测试复现入口未实现，再补齐成功、三角色、禁用域名已有账号、未注册／未验证／停用、格式、重发／冷却／并发、不同用途隔离、SMTP／真实 SQL／hook 拒绝保存恢复、无用户或会话变更，以及原生入口不可绕过。SMTP 用替身，真实 helper 只测试发送前的无网络拒绝。

真实测试仅使用 PASSWORD_RESET_TEST_DATABASE_URL，必须等于 DATABASE_URL，主机 127.0.0.1，库名匹配 folinel_password_reset_test_[a-z0-9_]+ 且不带查询参数；先在独立空库显式应用已有 0000–0004，再运行。不得回退到开发／生产库，不改真实环境文件。

```bash
DATABASE_URL="$PASSWORD_RESET_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/password-reset-request.integration.test.ts
```

### 核心文件

- `apps/api/src/routes/auth-password-reset/index.ts`、`model.ts`：本页申请只接收邮箱，声明逐状态响应与 OpenAPI；后续确认复用此路由模块，所有项目响应不缓存。
- `apps/api/src/auth/password-reset.ts`：邮箱资格、成熟限流、同邮箱事务锁、持久发送间隔、官方 OTP 调用及 SMTP 等待；不执行身份、密码或会话写入。
- `apps/api/src/auth/otp-creation.ts`、`config.ts`：注册与找回共用的生成保存核验，只扩展官方 server-only 找回用途的轮换，不开放原生入口。
- `apps/api/src/email/smtp.ts`：增加找回密码邮件模板，复用严格 TLS transport，失败抛固定脱敏错误。
- `apps/api/tests/password-reset-request.test.ts`、`password-reset-request.integration.test.ts`：契约及真实库行为；`fixtures/password-reset-server.ts` 验证独立 Bun HTTP 进程，`fixtures/verification-hooks.ts` 通过官方配置注入保存故障。

已应用 `0000`–`0004` 时无需新迁移；在 workspace 根目录 `bun run dev` 重启 API，再按上面的 JSON 请求调用申请入口。缺少既有迁移时仍由开发者明确确认数据库后应用，代理没有检查或修改业务库。客户端和管理界面未修改，申请成功后使用[项目确认入口](api-password-reset-confirm.md)。

### 实际验证（2026-11-26）

- 三项先行测试按预期失败：申请路径为 404，不能满足成功及资格错误契约；实现后找回密码独立库 **40 项通过**，包括三角色、账号／会话不变、并发／重发、旧码及错误次数恢复、用途隔离、SMTP 等待和 SQL／期限／历史邮箱异常。
- 发现旧测试依赖已不公开的内部 hook 队列，部分故障在注入阶段提前失败。改用官方 databaseHooks 配置，并断言真正到达拒绝创建／SQL 保存阶段；找回测试及注册 **55 项回归**重新通过。两个新间隔测试先复现错误 200，再补持久值和创建时间核验后通过。
- 延迟唯一约束只在 PostgreSQL COMMIT 阶段触发失败，实测 SMTP 替身已接受后仍返回脱敏 500，并恢复旧 OTP／间隔；测试约束由 finally 移除。这不等于已覆盖提交连接断线的所有不确定结果。
- 独立 Bun HTTP 进程验证跨进程发送间隔、404／403／422、真实 SMTP helper 的发送前 503 回滚和原生白名单；测试期间不连接真实 SMTP。
- Node.js 24.22.1 下常规完整测试 **487 项通过**，真实数据库测试默认跳过；八组分别指定隔离库运行，至多两组并行，共 **280 项通过**：

  | 隔离库行为 | 测试数 |
  | --- | ---: |
  | 找回密码申请 | 40 |
  | 注册密码归属 | 55 |
  | 首个超级管理员初始化 | 7 |
  | 禁用邮箱域名管理 | 15 |
  | 管理员任免 | 40 |
  | 分页／邮箱精确用户查询 | 35 |
  | 更换邮箱申请 | 47 |
  | 更换邮箱确认 | 41 |

  合计 **767 项通过**，没有放宽断言、修改测试超时或连接业务库。
- workspace typecheck、lint、build、OpenAPI 生成通过；Drizzle 官方生成检查无 schema／迁移差异，生成元数据未变。新契约只公开一个找回申请 POST 和原有三个原生入口，不返回流程 ID 或凭据。
- 本机真实库工具使用临时目录中的 `@embedded-postgres/linux-x64@18.7.0-beta.19`（PostgreSQL 18.7），不加入应用依赖；仅监听 127.0.0.1，关闭失败语句／参数和失败行详情输出。
- 八套自建隔离库已清理为零用户、凭据、会话、验证码和审计，恢复三条初始域名并保留五条既有迁移，故障约束为 0、测试库活动连接为 0。测试 Bun HTTP 子进程已退出，自建 PostgreSQL 已停止；日志核对未出现测试密码字面值、OTP 哈希、认证头或失败语句／行详情。`git diff --check` 通过，未提交／推送，未操作业务库、真实环境文件、收费资源或客户端源码。

申请小步骤完成后曾停止等待用户确认；用户随后另行授权补齐“验证并重置密码”，见[确认说明](api-password-reset-confirm.md)。账号与用户管理剩余项见 [模块清单](remaining-work.md#当前大模块账号与用户管理)。真实 SMTP/TLS 投递、跨邮箱防滥用／分布式总流量限制和客户端接入仍未验收。
