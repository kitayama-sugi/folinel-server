# 注册密码归属修正（不使用流程 ID）

## 目标与边界

保留邮箱／密码输入、收邮件 OTP、验证后直接登录的体验，不使用 registrationId／requestId。申请阶段不创建用户、保存密码或建立会话；客户端仅在内存暂存最初输入的密码，确认时提交邮箱、OTP 和密码，完成后清除，不写本地缓存或日志。客户端接入另行实现，本步只改 API、测试和文档。

新账号验证成功后才创建并保存密码；存量未验证普通账号由邮箱主人验证后沿用内部用户 ID，清除之前未证明归属的密码、登录方式和会话，再保存本次密码。已验证账号不能通过注册覆盖密码，停用或非普通账号也不能借此恢复、提权。角色默认且保持 user，会员和内容不变，不扩展找回密码、OAuth、管理界面或设备管理。

## 契约

- `POST /api/v1/auth/register`：`{ email, password }`，密码 8–128 字符，仅校验并丢弃，不保存。成功 `{ data: { expiresAt, resendAfter: 60 } }`，无用户、会话或流程 ID。
- `POST /api/v1/auth/resend`：`{ email }`，与申请复用发码、域名及资格检查，相同响应；同邮箱轮换旧 OTP，失败恢复旧记录。
- `POST /api/v1/auth/verify-registration`：`{ email, otp, password }`，邮箱去空白并转小写，OTP 为六位 ASCII 数字字符串。密码是客户端暂存的初始输入；不接受前端角色、目标用户、会话或流程编号。成功 `{ data: { token, user: { id, email, emailVerified: true, role: "user" } } }`，同时使用官方 Bearer 插件产生的 `set-auth-token`；项目接口不返回 Cookie。

所有响应 `Cache-Control: no-store`。这里只使用 Bearer，客户端需要完整资料时主动调用 `GET /api/auth/get-session`。确认不会发第二封邮件或要求再输入密码。

| HTTP | 错误 |
| --- | --- |
| 400 | INVALID_JSON；确认的 INVALID_VERIFICATION_CODE（错误、不存在、已消费或已清理）。 |
| 403 | EMAIL_DOMAIN_BLOCKED、FORBIDDEN（停用／非普通账号），或确认的 REGISTRATION_ATTEMPTS_EXCEEDED。 |
| 409 | EMAIL_ALREADY_REGISTERED；已验证账号拒绝申请／确认，重放不覆盖密码、不重复会话或审计。此响应会暴露邮箱已注册这一事实，不返回账号资料。 |
| 410 | REGISTRATION_CODE_EXPIRED，库明确识别过期或流程执行超过有效期；已清理时为 400。 |
| 422 | INVALID_REQUEST，邮箱、OTP、密码或正文格式无效，不回显输入。 |
| 429 | RATE_LIMITED，带整数秒 Retry-After。 |
| 503 | 发码 EMAIL_DELIVERY_FAILED，SMTP 未确认成功，回滚 OTP／发送间隔。 |
| 500 | INTERNAL_SERVER_ERROR，库、数据库、存储或身份结果异常；不返回底层异常、密码、OTP 或会话。 |

不再提供原生邮箱验证入口：`/api/auth/email-otp/verify-email`、链接验证、原生注册、OTP 登录、发码、设置／重置密码及管理接口都不能绕过本流程。已有密码登录、会话查询和退出保持库契约。旧客户端必须切换到项目确认接口并提交密码，不保留危险兼容层。

## 依赖能力核对（2026-11-25）

沿用 Better Auth／Drizzle adapter 1.7.18、Elysia 2.0.0-rc.3、@elysia/openapi 2.0.0-rc.1、Drizzle ORM 0.45.2、pg 8.23.1、Nodemailer 10.3.1、Zod 4.6.7、rate-limiter-flexible 11.5.0。Bun 1.4.4 运行服务，Node.js 24.22.1 运行工具；本步不新增依赖、schema 或迁移。

实施前查阅官方 Email OTP、密码与配置文档，并检查锁定版本源码及公开类型：

- `createVerificationOTP` 是 server-only，生成／哈希／保存 sign-in 用途 OTP，不调用邮件回调，也不创建账号。显式等待现有 SMTP helper 并检查请求隔离的投递结果，不用已知吞异常的 sendVerificationOTP。该 server-only 调用的 verification hook 实测 path 为 `virtual:`；只在该路径及 sign-in 用途轮换同标识旧 OTP，错误恢复路径不轮换计数。
- 该生成接口不检查 verification create hook 返回 null：hook 拒绝保存时仍会返回 OTP。项目在发送前核验一次真实创建及已保存的哈希、期限和初始计数；缺失或异常为 500 并回滚，不发不可用验证码。此行为已用官方 hook 拒绝保存的真实库测试覆盖。
- `signInEmailOTP` 验证并原子消费 sign-in OTP，新邮箱自动创建已验证用户；存量未验证账号调用官方 `revokeUnprovenAccountAccess` 清理旧登录方式及会话并验证邮箱。原生接口会允许已验证用户 OTP 登录，项目必须先锁定资格并限制原生用户查询，不能把它直接作为公开注册接口。
- `setPassword` 是 server-only，通过敏感会话中间层检查新生成的 Bearer，复用库的长度校验、scrypt 和 credential 保存；仅无密码时可设置。内存替身实测新用户和存量未验证用户均可完成，旧密码不能再登录；不手写哈希、会话或验证码比较。
- 官方存量清理的 findAccounts 未显式分页，受默认查询上限影响。项目在已经证明邮箱归属后仅通过官方 adapter 条件删除剩余旧账号链接／会话，不枚举凭据，随后设置新密码并核验结果；不宣称库原生覆盖任意数量旧链接。
- 原生普通错误会恢复同哈希、同期限和加一计数后抛错。外层须核验消费及恢复结果后正常返回以提交错误次数；第五次保存官方计数 5 并返回 403，之后耗尽消费回滚，仍拒绝正确码。异常则回滚整个流程，不自行比较或递增 OTP。
- 全局关闭密码原生注册、默认验证发信和验证后自动登录，关闭认证库日志；项目只公开原生密码登录、查询会话和退出。受控官方 Admin createUser 初始化／测试能力不变。
- PostgreSQL 事务级 advisory lock 串行化同邮箱申请、重发和确认，包括尚无用户行时；已有用户另加行锁并重新检查资格。锁在事务结束自动释放，没有客户端编号、持久轮次表、终态或 DI 容器。锁只覆盖遵循本协议的代码；受控外部账号竞争仍须失败回滚，不能宣称取消所有在途请求。

依据：[Email OTP](https://www.better-auth.com/docs/plugins/email-otp)、[邮箱密码](https://www.better-auth.com/docs/authentication/email-password)、[选项与 hooks](https://www.better-auth.com/docs/reference/options)、[Drizzle 事务](https://orm.drizzle.team/docs/transactions)、[PostgreSQL advisory lock](https://www.postgresql.org/docs/18/explicit-locking.html#ADVISORY-LOCKS)、[Elysia 2 校验](https://next.elysiajs.com/essential/validation/)。以锁定版本和项目行为测试为准，不混用 v1 插件。项目约定的 PostgreSQL skill 当前不可加载，数据库核对使用官方文档，不将其当作已执行的审查。

## 请求流程与失败恢复

1. 校验格式并消耗对应的单邮箱内存限流点数，再按规范化邮箱取得事务级锁（锁等待上限 5 秒），读取／锁定当前用户并检查域名、验证、角色和停用状态。
2. 发码使用现有成熟内存限流：单邮箱每进程 60 秒最多 3 次格式有效的尝试，包括资格／域名拒绝和发送失败；数据库固定值发送间隔保证成功生成阶段至少相隔 60 秒。SMTP 耗时包含在间隔内；这不是跨邮箱或分布式防滥用系统。
3. 调用官方 server-only 生成 OTP，保存仅用于发送间隔的固定值，显式等待 SMTP；再次检查资格／域名／期限后提交。发信失败不留下新用户、密码、会话或新码；已有码、错误次数和间隔恢复。SMTP 已接受但事务失败时，已发邮件中的新码不可用，客户端重新申请。
4. 确认单邮箱每进程 60 秒最多 10 次格式有效的尝试，包括资格拒绝和失败，复用官方 OTP 消费和错误次数。服务端限定原生查找结果必须与锁定主体一致且仍未验证；不会因为伪造 Cookie／Bearer／用户 ID 改到另一账号。
5. OTP 成功后才建立库会话；在同一尚未提交的事务里清除存量不可信链接／旧会话、调用官方 setPassword 并核验当前用户、凭据、新会话和规则。只有新密码、邮箱验证、OTP 消费、会话和 user.registered 审计全部提交后才返回 token，未提交会话对其他连接不可见。
6. 重放、并发、规则变化或任一步异常不能覆盖已验证账号、重复审计或发布半成品会话；数据库提交断线仍可能结果不确定，不提供自定义幂等编号／恢复状态。

## 验证与运行

覆盖成功、重复注册本次密码、旧预注册密码／链接／会话清理、三角色与禁用域名、旧入口不可绕过、格式、五次错误与并发、同邮箱申请／重发／确认及两个独立 Bun 进程、SMTP／凭据／会话／审计真实 SQL 失败及恢复。邮件使用替身；真实 SMTP helper 仅测试地址检查的无网络拒绝，不输出动态密码、OTP、token、Cookie 或数据库记录。

真实测试只使用新增 `REGISTRATION_TEST_DATABASE_URL`，必须等于 DATABASE_URL，主机为 127.0.0.1，库名匹配 folinel_registration_test_[a-z0-9_]+ 且不带查询参数。只在显式隔离空库应用现有 0000–0004，验证五类业务表为空和初始三条域名后才清理。没有代为连接或迁移业务库，不修改真实环境文件。

```bash
DATABASE_URL="$REGISTRATION_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/registration.integration.test.ts
```

### 核心文件与使用

- `apps/api/src/auth/registration.ts`：同邮箱事务锁、资格／域名检查、官方生成与消费 OTP、SMTP 等待、密码及会话核验、成功审计。服务接收明确的邮箱／OTP／密码参数，不接收 Elysia context 或客户端角色。
- `apps/api/src/routes/auth-registration/index.ts`、`model.ts`：三个项目入口、格式和响应契约。申请路由不将密码传给发码服务；确认只传邮箱、OTP 和密码。
- `apps/api/src/auth/config.ts`、`app.ts`：安全配置、原生路由白名单及文档同步；关闭默认注册与验证入口，避免绕过。
- `apps/api/src/auth/otp-attempts.ts`：只核验锁定版本的消费／错误计数结果；注册和更换邮箱共用，不自行生成、比较或递增 OTP。
- `apps/api/tests/registration.integration.test.ts`、`apps/api/tests/auth-registration.test.ts`：真实 PostgreSQL 行为、接口映射及不可绕过测试。`apps/api/tests/fixtures/registration-server.ts` 只为跨 Bun 进程测试启动本机 HTTP 服务，结束时关闭。

已应用 `0000`–`0004` 的开发库无需迁移，只需重启 API（workspace 根目录 `bun run dev`）并使用上面的项目接口。若审计／权限迁移尚未应用，仍由开发者确认 DATABASE_URL 后显式迁移；本步不代为检查或改动业务库。客户端暂存密码并随确认提交是新的接入要求，客户端代码未修改。

### 实际验证结果（2026-11-25）

- 实现前两项核心 PostgreSQL 测试按预期失败：申请提前创建用户、项目确认入口为 404。实施后注册隔离库 **55 项通过**，验证本次密码生效、旧密码失效、内部 ID 不变、110 个旧链接／会话清理、无半成品账号及原生入口不可绕过。
- 两个独立 Bun 进程通过真实 HTTP 验证数据库发送间隔、五次错误不丢失和正确确认只提交一次。SMTP 失败、hook 拒绝保存、OTP／间隔／凭据／会话保存步骤中的真实 SQL 故障和审计约束故障均测试回滚及恢复，不使用真实 SMTP。
- Node.js 24.22.1 下常规完整测试 **423 项通过**，222 项真实数据库测试默认跳过；七组分别使用明确隔离库执行，全部通过：

  | 隔离库行为 | 测试数 |
  | --- | ---: |
  | 注册密码归属 | 55 |
  | 首个超级管理员初始化 | 7 |
  | 禁用邮箱域名管理 | 15 |
  | 管理员任免 | 40 |
  | 分页用户列表 | 17 |
  | 更换邮箱申请 | 47 |
  | 更换邮箱确认 | 41 |

  合计覆盖当前 **645 项测试**。邮箱确认有一项在六组并行时触发默认 5 秒超时，单独重跑整组 41 项全部通过；未放宽断言、修改超时或业务实现。
- workspace 的 typecheck、lint、build 及 OpenAPI 生成通过；生成文件与当前源码契约逐项一致，确认正文要求 email／otp／password，不含流程 ID，只公开三个原生入口。Drizzle 官方再次生成报告无 schema 差异，全部迁移及元数据文件哈希未变；`git diff --check` 通过。
- 七套隔离库清理后用户、凭据、会话、OTP 和审计均为 0，恢复三条初始域名及已有五条迁移，故障约束均已移除。测试 Bun HTTP 子进程全部退出，代理自行启动的 PostgreSQL 已停止；没有操作业务库、真实环境文件、收费资源或客户端源码，也未提交／推送。
- API 没有新增敏感输出；认证库及 SMTP transport 日志关闭，临时 PostgreSQL 使用不输出失败行／语句参数的日志配置并检查未出现测试密码、OTP 哈希或会话响应头。真实 SMTP/TLS 投递、跨邮箱滥用防护、分布式总请求限流和数据库提交断线的不确定结果仍不属于本步。

### 共用 OTP 回归补充（2026-11-26）

找回密码申请复用本功能的生成保存核验，提取到 `apps/api/src/auth/otp-creation.ts`，注册的 sign-in 用途、密码归属和接口不变。发现旧测试注入的内部 hooks 队列已不公开，部分故障会在注入阶段提前失败；先前的通过计数不能单独证明这几项 hook／SQL 故障到达预期阶段。本次改为通过官方 databaseHooks 配置保留项目轮换并注入故障，增加到达创建拒绝／保存阶段的断言，再在新独立库重跑全部 **55 项通过**。不把该测试修正解释为开放原生入口或扩展注册需求。 [找回申请与完整回归](api-password-reset-request.md#实际验证2026-11-26)

本步完成后停止，等待用户确认，不自动扩展完整身份系统或管理界面。
