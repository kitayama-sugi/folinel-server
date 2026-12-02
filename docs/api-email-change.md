# 申请更换邮箱

## 本步范围

`POST /api/v1/account/email-change/request`：已登录、当前邮箱已验证且未停用的用户申请更换自己的邮箱，发送新邮箱验证码。用户于 2026-11-25 决定不使用申请 ID；服务端只保留官方 OTP 和最小发送间隔，不保存确认轮次、邮箱快照或终态。普通用户、管理员、超级管理员均可申请自己的账号；不接受客户端操作者 ID 或角色，不修改管理界面。

申请接口本身不修改原邮箱、验证状态、密码、角色、会员或登录会话。[确认接口](api-email-change-confirm.md) 提交 `newEmail` 和 OTP 后才更换邮箱；内部 `userId` 始终不变。下文历史测试结果保留原申请步骤的记录，取消 ID 后必须重新验证。

## 请求与响应

```http
POST /api/v1/account/email-change/request
Authorization: Bearer <token>
Content-Type: application/json
```

```json
{ "newEmail": "new@example.com" }
```

新邮箱原始输入最多 254 字符，服务端去除首尾空白、转为小写，再以现有 Zod 校验标准邮箱；本步不新增 Unicode 本地部分或国际化邮箱输入能力，IDNA 域名可用 ASCII/Punycode。只检查新邮箱的禁用域名及其子域名，原邮箱命中规则的已有账号仍可申请允许的新邮箱。相同邮箱和已占用邮箱返回 409，不发码。

要求最近 15 分钟内创建的有效 Bearer 会话，且非代登录；旧会话返回 `SESSION_NOT_FRESH`，需要重新登录。仅 Cookie 不够。这是申请敏感身份变更的业务限制，不要求再次提交密码，也不新增旧邮箱验证码流程。

成功返回 200：

```json
{
  "data": {
    "newEmail": "new@example.com",
    "expiresAt": "2026-11-25T10:10:00.000Z"
  }
}
```

不返回 `requestId` 或其他客户端流程编号。验证码有效期最多 10 分钟，从生成阶段开始计算；响应使用 `Cache-Control: no-store`，不返回验证码、旧邮箱、用户对象或会话。

| HTTP | 行为 |
| --- | --- |
| 200 | SMTP 已接受邮件，并提交验证码、发送间隔及成功审计；原邮箱不变。不是“邮箱已经更换”或“邮件保证到达收件箱”。 |
| 400 | `INVALID_JSON`，正文无法解析。 |
| 401 | `UNAUTHORIZED`，没有有效 Bearer，或操作期间会话失效。 |
| 403 | `FORBIDDEN`（停用／代登录）、`EMAIL_NOT_VERIFIED`、`SESSION_NOT_FRESH` 或 `EMAIL_DOMAIN_BLOCKED`。 |
| 409 | `EMAIL_UNCHANGED` 或 `EMAIL_ALREADY_USED`；不披露占用账号 ID、角色或其他资料。 |
| 422 | `INVALID_REQUEST`，正文或新邮箱格式无效。 |
| 429 | `RATE_LIMITED`，附整数秒 `Retry-After`。 |
| 503 | `EMAIL_DELIVERY_FAILED`，SMTP 未确认成功；不回显底层异常。 |
| 500 | `INTERNAL_SERVER_ERROR`，数据库、库调用、回调或数据结构异常；不回显敏感内容。 |

同一用户两轮成功申请的生成阶段至少相隔 60 秒，计时从申请记录创建时开始，等待 SMTP 的耗时包含在间隔内；不是“成功响应之后再完整等待 60 秒”，也不保证邮件到达顺序。当前请求限制为同进程每用户 60 秒内最多 3 次有效身份下的申请尝试，域名／占用／SMTP 等失败尝试也计入；无效正文、无效邮箱格式和不符合账号资格的请求不计入此发码限流。不以客户端 IP、邮箱或自报用户 ID 为限流键。

相同目标重发轮换官方 OTP 记录；不同目标的未过期验证码各自有效，不要求只确认最新申请，但不能跨目标或账号混用。申请不预留新邮箱，确认时重新检查占用、禁用规则和当前账号状态。按用户保存的发送间隔记录值为固定 `cooldown`，不包含邮箱或终态，确认不读取或修改它。旧元数据若仍存在，只用生成时间约束剩余冷却，后续成功发码替换为固定值，不保留旧确认接口。

## 第三方能力核对（2026-11-25）

实施和简化前核对现有 package/lock、官方文档及 Better Auth 1.7.18 源码；沿用 Elysia 2.0.0-rc.3、Drizzle ORM 0.45.2、Drizzle adapter 1.7.18、pg 8.23.1、Nodemailer 10.3.1、Zod 4.6.7。Bun 1.4.4 运行 API，Node.js 24 运行开发工具；React／Flutter 使用相同 JSON 和 Bearer 契约。取消 ID 不新增依赖、schema 或迁移。

- 官方 Email OTP 的 `requestEmailChangeEmailOTP` 原生生成、哈希并保存 `change-email` OTP，其标识绑定原样的内部用户 ID 与规范化新邮箱，不以可变邮箱作为用户主键。复用此 API，不手写 OTP、密码哈希或验证算法。
- 不使用通用 `sendVerificationOTP`：它不允许 `change-email`。也不将 `createVerificationOTP` 的 email 参数拼接用户 ID，因为该 API 会把整个输入转小写，破坏区分大小写的内部 ID。原生变更 API 按正确的原始 ID 绑定。
- 原生请求的 `runInBackgroundOrAwait` 会吞邮件回调异常，已核对源码。因此回调在请求隔离的 AsyncLocalStorage 中同步捕获一次 OTP，不真实发信；项目服务在外层显式等待 Nodemailer。捕获主体、邮箱或数量不符即拒绝，不能把吞异常的成功响应当作投递成功。
- 启用 Email OTP 的 `changeEmail.enabled`，但继续关闭原生 `/api/auth/email-otp/request-email-change`、`/email-otp/change-email` 和核心 `/change-email` 等路由。仅通过项目接口执行域名、资格、SMTP、审计和会话规则，不要求申请 ID。
- 复用已有事务认证实例、官方验证存储 adapter 和现有 `verification` 表：OTP 由库以哈希及尝试计数保存；按用户保存的另一条记录只含固定值 `cooldown` 和生成时间。其数据库主键不暴露为客户端流程编号。库清理过期记录，不手写清库脚本。
- 原生请求没有跨目标的单用户发码间隔；项目只保留 60 秒冷却，不再补确认轮次。通过官方 adapter 替换间隔记录；绑定外层 `READ COMMITTED` 事务，失败恢复旧间隔和 OTP。
- 原生申请不会主动删除同标识旧 OTP。已核对 1.7.18 的公开类型与实现支持 `databaseHooks.verification.create.before`，仅在原生申请路径触发，以库传入的 identifier 调用官方 adapter 删除同目标旧码，再让库创建新码；不手写 OTP 标识构造，不改变注册验证用途。切换目标后的不同邮箱 OTP 各自有效；关联、原子消费及错误计数的独立验证见[确认说明](api-email-change-confirm.md)。
- 事务认证选项原先名为 `readOnly`，实际只关闭库会话写入；改为更准确的 `readOnlySession`，供只读列表和写入验证码的申请共同使用。数据库只读属性仍由列表事务自己设置；初始化、任免与原生认证默认行为不变。
- 原生 OTP 的 HTTP 限流不能假定覆盖服务端 `auth.api` 转调。新增 `rate-limiter-flexible` **11.5.0**，用途仅为 `RateLimiterMemory` 的每用户申请尝试限制；2026-11-25 核对 NPM 精确版本、维护者仓库源码及 **ISC** 许可，与现有许可兼容。无新框架、Redis 或收费资源，不使用其他存储适配器。
- 内存限流只适用于当前单 Bun 进程，重启会重置尝试计数，多进程不会共享计数；成功申请的数据库 60 秒重发间隔仍跨进程保留。多进程部署前必须切换成熟的共享存储限流方案，不能宣称本步是全局分布式限流或完整防滥用系统。

依据：[Email OTP 更换邮箱](https://www.better-auth.com/docs/plugins/email-otp#change-email-with-otp)、[数据库与验证存储](https://www.better-auth.com/docs/concepts/database)、[用户与账号](https://www.better-auth.com/docs/concepts/users-accounts)、[Nodemailer SMTP](https://nodemailer.com/smtp)、[rate-limiter-flexible 示例与单进程范围](https://github.com/animir/node-rate-limiter-flexible/wiki/Overall-example)、[11.5.0 元数据](https://registry.npmjs.org/rate-limiter-flexible/11.5.0)、[Elysia 2 校验](https://next.elysiajs.com/essential/validation/)。

## 请求流程与原子性

1. 路由只接收 newEmail 和 Bearer；认证在绑定事务且禁用库日志的实例中执行，主体始终来自库验证后的会话。
2. 设置 5 秒锁等待限制，按当前内部 ID 锁定用户行，再读取会话并检查当前验证／停用／代登录及 15 分钟新鲜度，防止鉴权后的状态变化绕过限制。
3. 消耗库的每用户限流点数，检查当前成功申请的重发间隔、新旧邮箱差异、域名规则及占用。
4. 调用原生申请 API 生成已绑定的哈希 OTP，捕获本次邮件；通过官方 adapter 替换发送间隔记录，再显式等待 SMTP。
5. SMTP 后再次直接检查会话、域名及占用。记录 `user.email_change_requested` 审计，target 为内部用户 ID，不记录邮箱或 OTP。退出事务后才映射预期错误；任何失败都不能吞异常提交部分申请。

SMTP 与 PostgreSQL 不能形成同一外部事务：邮件可能已被接收，但之后发现状态变化或数据库失败而回滚，邮件中的码会不可用。数据库提交连接中断时结果可能不确定，可在冷却结束后重新申请；本步不提供请求恢复查询或幂等重放。审计不是防篡改归档，不开放审计修改／删除。

## 运行与验证边界

复用 `0000`–`0004`，不新增表或迁移，不操作业务库或真实账号，不修改真实环境文件。SMTP 使用现有环境变量和固定发件人 `noreply@whispera.ink`，要求 TLS／STARTTLS 及证书校验。

真实测试使用新增 `EMAIL_CHANGE_TEST_DATABASE_URL`，必须与 `DATABASE_URL` 完全相同；主机严格为 `127.0.0.1`，库名须匹配 `folinel_email_change_test_[a-z0-9_]+`，不接受 URL 查询参数。仅在该显式独立空库应用现有迁移，并确认用户、凭据、会话、验证及审计表为空、三条初始域名存在后测试。测试 SMTP 使用替身，不真实发信；其他集成测试仍分别使用各自独立库。

```bash
DATABASE_URL="$EMAIL_CHANGE_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/email-change-request.integration.test.ts
```

## 核心文件与使用方法

- `apps/api/src/routes/account/index.ts`：项目申请入口、Bearer 前置检查、逐状态响应与 `Retry-After` 契约；`apps/api/src/app.ts` 组合路由与账户文档分类。
- `apps/api/src/auth/email-change-request.ts`：当前账号资格、限流、用户行锁、域名／占用检查，调用原生 OTP、保存最小发送间隔，显式等待 SMTP，提交成功审计；预期失败也必须先回滚。
- `apps/api/src/auth/config.ts`：启用官方更换邮箱 OTP，使用 verification hook 轮换同目标旧码；不扩大原生白名单。事务会话选项明确为 `readOnlySession`，列表调用方及测试同步改名，不改变其只读快照。
- `apps/api/src/email/email-change-delivery.ts`：请求隔离的验证码捕获与身份绑定；`apps/api/src/email/smtp.ts` 复用原有安全 transport，分别使用注册／更换邮箱模板，保留注册原有失败状态契约。
- `apps/api/package.json`、`bun.lock`：申请初始步骤引入固定版本的内存限流库；取消 ID 的简化步骤不新增或更换依赖，没有数据库 schema 或迁移改动。

在 workspace 根目录执行 `bun install --frozen-lockfile` 安装依赖，再执行 `bun run dev` 或重新加载 API。运行仍依赖现有 `0000`–`0004`；如果业务库尚未应用 `0003`／`0004`，开发者先确认目标连接并显式执行 `bun run --cwd apps/api db:migrate`，**不要再次清库**。本步没有连接业务库核对其迁移状态。

用当前已验证账号重新登录，从 `set-auth-token` 取得 Bearer，在安全 HTTP 客户端调用上面的 POST。保存新邮箱和期限，收到验证码后向[项目确认接口](api-email-change-confirm.md) 提交新邮箱和 OTP；确认成功前不能用新邮箱登录。不要把验证码、token 或 Cookie 粘贴到日志或 Git。实际发信须正确配置 SMTP 环境变量，发件地址仍固定为 `noreply@whispera.ink`。

## 历史验证结果（2026-11-25，含申请 ID 的旧版）

以下结果保留原步骤的记录，不是取消 ID 后的新契约结果；本次简化验证汇总见[确认说明](api-email-change-confirm.md)。

- 先写申请成功行为测试，确认未实现时返回 404，而期望为 200；再实现路由。补充轮换 hook 和异常元数据测试，也先确认失败再修复。
- 新增申请常规测试 **47 项**、验证码请求隔离／hook **12 项**、SMTP 模板／等待／错误脱敏 **12 项**，另增加 OpenAPI 账户契约测试。Node.js **24.22.1** 下完整常规测试 **348 项通过**，独立库测试默认跳过，不回退到业务库。
- 五套新建的本机 PostgreSQL **18.7** 独立数据库显式应用现有五条迁移：更换邮箱 **47 项**、用户查询 **17 项**、任免 **40 项**、初始化 **7 项**、域名／审计 **15 项**均通过。共 **126 项真实数据库测试**，与常规测试合计 **474 项**。
- 真实库覆盖大小写内部 ID、三角色仅操作自己、当前账号资格、禁用域名／子域名及动态规则、邮箱占用、成功冷却跨会话／进程计数重置、失败尝试限流、同用户和不同用户并发、同目标轮换、换目标替换轮次、SMTP 前外部连接看不到新申请，以及失败后恢复上一申请和 OTP 尝试次数。
- 实际 SQL 故障覆盖原生会话中间层、官方轮换 hook、申请元数据写入和审计写入；失败不能误报为未登录或已发送。原生邮件回调被库吞异常后仍返回 500、回滚且不真实发信／输出库错误。SMTP 后撤销会话、禁用域名、占用目标及会话变旧也均拒绝并回滚。共享注册／邮箱验证／验证后自动建立会话回归通过。
- Bun **1.4.4** 临时本机 HTTP 服务通过 **200／400／401／403／404／409／422／429／500／503** 验证，确认成功字段、哈希绑定、重试头、SMTP 失败恢复、真实审计失败回滚及未开放的原生入口；邮件全部使用替身，不输出动态 OTP 或会话凭据。
- workspace `typecheck`、`lint`、`build`、OpenAPI 生成、冻结 lockfile 安装及 `git diff --check` 通过。公开契约有申请 POST、三项成功字段及 429 重试头，不发布确认或原生绕过入口；Drizzle 生成检查无差异，无新迁移或手改元数据。
- 未修改管理界面源码、真实环境文件或业务库，也没有真实发信／验证收件箱投递；Nodemailer TLS 配置由替身测试检查，不等同真实 SMTP 握手验证。五套隔离库清理后用户、凭据、会话、验证码和审计均为零，保留三条初始域名和五条迁移，测试故障约束已恢复。临时 HTTP 和 PostgreSQL 服务在结束时停止。

确认步骤现已独立完成，详见[验证并确认更换邮箱](api-email-change-confirm.md)。这里只发送申请验证码，不把申请成功误报为邮箱已经更换；管理界面继续暂缓。
