# 找回密码确认重置

## 已确认的目标与边界（2026-11-26）

本步只补齐找回密码确认 API，不修改客户端或管理界面，不接入会员、手机号或微信。沿用已完成的[申请发码](api-password-reset-request.md)，无需登录，提交邮箱、六位 OTP 和新密码；不引入申请 ID、只确认最新申请规则或申请终态状态机。

用户确认：重置成功撤销该账号全部旧会话，不自动登录、不返回 token；OTP 错五次必须重新申请；新密码 8–128 字符，不 trim 或转换大小写，不能与当前密码按 Better Auth 的实际规则等效（包括其 Unicode 规范化）。相同密码只在有效 OTP 证明邮箱后拒绝；整个事务回滚，用户可用同一有效码提交不同密码。

user／admin／super_admin 均支持。确认时重新检查账号存在、已验证且未停用；未知邮箱明确 404，未验证／停用明确 403，停用优先。不自动注册、验证邮箱、恢复停用或改变角色。已有禁用域名不拦截。目标只由规范化邮箱及找回用途 OTP 决定，Cookie、Bearer、客户端用户 ID、角色或撤销选项均不参与。

## 请求与响应

```http
POST /api/v1/auth/password-reset/confirm
Content-Type: application/json

{ "email": "alice@example.com", "otp": "123456", "password": "NewPassword123!" }
```

邮箱原始长度 1–254，去首尾空白并转小写后使用现有 Zod 邮箱规则；OTP 必须恰好六位 ASCII 数字。新密码和 OTP 在 OpenAPI 中标记只写。成功 200：`{ data: { reset: true } }`，仅在密码、验证码消费、全部会话撤销和 `user.password_reset` 成功审计同一 PostgreSQL 事务提交确认后返回。不返回用户资料、Cookie 或 Bearer，之后用新密码调用原有密码登录接口。

| HTTP | 项目错误 |
| --- | --- |
| 400 | INVALID_JSON：无效 JSON；INVALID_VERIFICATION_CODE：错误／不存在／已使用或不同用途的 OTP。 |
| 403 | EMAIL_NOT_VERIFIED；USER_BANNED；PASSWORD_RESET_ATTEMPTS_EXCEEDED：五次错误后正确码也不能继续使用，必须重新申请。 |
| 404 | EMAIL_NOT_REGISTERED：当前邮箱没有对应账号。 |
| 409 | PASSWORD_UNCHANGED：有效 OTP 后发现新旧密码等效；PASSWORD_NOT_SET：已有账号没有可重置的密码凭据，不借此初始化新的登录方式。 |
| 410 | PASSWORD_RESET_CODE_EXPIRED：已过期的 OTP。 |
| 422 | INVALID_REQUEST：正文、邮箱、OTP 或密码格式无效，不回显输入。 |
| 429 | RATE_LIMITED：整数秒 Retry-After。 |
| 500 | INTERNAL_SERVER_ERROR：库／数据库、账号凭据关系、保存／撤销结果或提交异常，只返回固定脱敏错误。 |

所有项目响应 `Cache-Control: no-store`。每个规范化邮箱每进程 60 秒最多 10 次格式有效的确认尝试；资格、OTP、相同密码及系统失败也计入，无效格式不计入。OTP 的五次错误计数由库持久保存，与该内存限流独立；成功的确认不清除申请的数据库发送间隔。不是跨邮箱防滥用或分布式总流量限制。明确账号状态的选择会公开邮箱存在与资格状态，不宣称防账号枚举。

## 依赖与官方能力核对

2026-11-26 核对现有依赖、锁定源码和官方文档：Better Auth／Drizzle adapter 1.7.18、Elysia 2.0.0-rc.3、@elysia/openapi 2.0.0-rc.1、Drizzle ORM 0.45.2、pg 8.23.1、Zod 4.6.7、rate-limiter-flexible 11.5.0；Bun 1.4.4 运行 API，Node.js 24.22.1 运行工具。沿用当前 MIT／MIT-0／Apache-2.0／ISC 兼容许可证，不新增依赖、表或迁移。SMTP 保持 Nodemailer 10.3.1，本确认步骤不发邮件，也未配置外部 onPasswordReset 回调；未来外部邮件等副作用不能宣称随数据库事务回滚。

- 官方 `resetPasswordEmailOTP` 使用 `forget-password` 用途：先原子校验并恢复 OTP，再哈希新密码，最终再次原子消费 OTP 后重置凭据。错误码恢复时由库递增尝试次数；项目不生成、比较 OTP 或自行递增。
- 开启官方 `emailAndPassword.revokeSessionsOnPasswordReset`。当前无 secondary storage，官方 `deleteUserSessions` 经 adapter 按 userId 条件删除全部数据库会话，不受列表默认 100 条限制；项目仍检查实际清理完整，不能只相信库的 `success: true`。
- 原生重置会把未验证邮箱自动改为已验证，也允许创建缺失的密码凭据；并不覆盖本项目的停用、资格、密码等效、成功审计及跨业务并发规则。项目在调用前锁定用户和凭据，补资格限制；观察两次真实消费及密码写入，检查新哈希、全部撤销和非目标状态，再写最小审计。不直接开放原生入口，不声称完全原生覆盖。
- 项目外层 Drizzle 事务让库所有读写复用同一 PostgreSQL 连接。与申请共用 `password-reset:${email}` 事务锁，与登录／改密码／停用／更换邮箱共用用户行锁，五秒锁等待上限。同码并发仅一次成功；公开旧密码登录要么先完成并被撤销，要么在重置后验证失败，不遗漏在途旧密码新建的会话。
- 官方 `findVerificationValue` 默认顺带清理整张验证码表的过期记录，不能满足本接口只处理目标找回码的边界。确认事务实例单独开启官方 `verification.disableCleanup`，仍由原生检查／清理目标过期码，不改变其它用途或邮箱的记录，也不全局改变注册等已有流程。
- 五次错误持久保存：普通错误提交库的计数恢复；第五次返回耗尽。之后回滚库对耗尽记录的消费，保留计数 5，直到重发或过期；没有额外终态。成功才最终消费 OTP。系统故障和相同密码拒绝回滚全部密码／OTP／会话／审计写入。
- 已证明邮箱的目标内部 user ID 作为成功审计操作者及目标；不记录密码、OTP／哈希、Bearer、Cookie、邮箱、IP 或 User-Agent。不扩大为完整认证审计，不提供审计修改／删除 API。

依据：[Email OTP 重置](https://www.better-auth.com/docs/plugins/email-otp#reset-password-with-otp) · [密码及会话配置](https://www.better-auth.com/docs/authentication/email-password) · [数据库 hooks](https://www.better-auth.com/docs/concepts/database#database-hooks) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [PostgreSQL 行锁](https://www.postgresql.org/docs/18/explicit-locking.html#LOCKING-ROWS) · [Elysia 2 校验](https://next.elysiajs.com/essential/validation.md)。以当前安装的源码／类型及项目级行为测试为准，不混入 Elysia v1 插件。React 可按项目 POST 接口或 Eden 接入，Flutter 按生成的 OpenAPI 接入；本步不修改两端。

## 请求流程与已知边界

1. 校验三个输入，消耗成熟内存限流；开启事务，同邮箱锁后锁定当前用户与唯一密码凭据，重新检查资格。
2. 在该事务的 Better Auth 实例调用官方 OTP 重置，观察两次同用途消费、一次目标密码写入及官方全部会话撤销；普通 OTP 错误只提交官方错误次数，不能修改账号／密码／会话或写成功审计。
3. 核验实际新密码、非目标字段和全部会话已删除；有效码证明后用库的密码校验判断新旧是否等效，相同则回滚，仍可提交不同密码。
4. 记录一次成功审计，复查 OTP 未跨过期，提交确认后才发项目成功响应。明确数据库失败回滚；COMMIT 确认时断线仍可能结果不确定，不能承诺所有 500 都表示未重置。
5. 重置不会追溯取消已经在执行的业务请求；不改变其它邮箱／其它用途的 OTP、不重置发送间隔。邮箱变更或停用先完成时，旧邮箱确认／停用账号不能继续重置。不实现平台登录绑定、设备登记或数量限制。

## 验证与运行

本步先写核心行为测试复现确认入口尚未实现，再补齐项目契约、成功／失败／权限／并发及回滚测试。SMTP 一律使用替身，确认不得发真实邮件。

真实库仅使用 `PASSWORD_RESET_CONFIRM_TEST_DATABASE_URL`，必须等于 `DATABASE_URL`，主机 `127.0.0.1`、库名 `folinel_password_reset_confirm_test_[a-z0-9_]+`，不带查询参数；在独立空库显式应用现有 `0000`–`0004` 后执行。不得回退到业务库，不改真实环境文件。

```bash
DATABASE_URL="$PASSWORD_RESET_CONFIRM_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/password-reset-confirm.integration.test.ts
```

### 核心文件

- `apps/api/src/routes/auth-password-reset/index.ts`、`model.ts`：匿名确认 POST、三个输入、固定项目错误和只写字段，成功仅返回 reset。
- `apps/api/src/auth/password-reset-confirm.ts`：输入及成熟限流、邮箱／用户／凭据锁、官方重置调用与消费观察、等效拒绝、实际密码／会话／状态核验和事务审计；没有新通用框架或手写密码／OTP 算法。
- `apps/api/src/auth/config.ts`：开启官方重置全部会话撤销；仅确认事务实例关闭验证码全表清理，保持原生白名单和其它账户动作配置。
- `apps/api/tests/password-reset-confirm.test.ts`、`password-reset-confirm.integration.test.ts`、`fixtures/password-reset-confirm-server.ts`：38 项接口契约及 71 项隔离库行为，包括独立 Bun HTTP 进程；OpenAPI 测试补匿名、只写和固定输出断言。旧测试移除两个“确认尚未实现”的过时案例，保留全部原生绕过拒绝测试。

### 实际验证（2026-11-26）

- 三项先行真实库测试先复现确认路径 404，再完成成功重置、错误次数持久增加，以及相同密码拒绝／同码改用不同密码。
- 本步 **71 项隔离库通过**：三角色、匿名主体与禁用域名、发码后资格重查、身份字段不变、六位用途／邮箱隔离、五次错误及并发计数、重放／重发／发送间隔、8／128 边界及字符保持、Unicode 等效拒绝、超过 100 条完整会话清理、历史邮箱／凭据／OTP 异常、保存拒绝／漏删／真实 SQL／审计 INSERT／COMMIT 失败回滚。
- 三项测试先复现官方查码清理了其它邮箱／用途的过期记录；仅确认实例开启官方 disableCleanup 后通过。另两项先复现服务接受原始超长邮箱，以及 OTP 消费瞬间过期误报 500；补原始长度与过期映射后通过，不改变 OTP 算法或业务权限。
- 登录并发注入改用官方 session.create hook，确认确实进入公开登录实际建会话阶段，另连接 NOWAIT 证明用户锁已持有。覆盖登录先完成／重置先完成、重发、已登录改密码／更换邮箱和双向停用竞争；没有放宽测试超时或断言。
- 独立 Bun HTTP 进程验证确认成功、不返回 Cookie／Bearer、全部旧会话失效、新旧密码登录、跨进程五次耗尽、404／422 和原生白名单，不连接真实 SMTP。
- workspace 常规完整测试 **610 项通过**；默认跳过真实库，随后十一组各自明确指定独立库，至多两组并行，**481 项通过**：

  | 隔离库行为 | 测试数 |
  | --- | ---: |
  | 找回密码确认 | 71 |
  | 找回密码申请 | 40 |
  | 注册密码归属 | 55 |
  | 首个超级管理员初始化 | 7 |
  | 禁用域名管理 | 15 |
  | 管理员任免 | 40 |
  | 分页／邮箱精确用户查询 | 35 |
  | 更换邮箱申请 | 47 |
  | 更换邮箱确认 | 41 |
  | 已登录改密码 | 43 |
  | 用户停用／详情／筛选及会话管理 | 87 |

  合计 **1091 项通过**，未连接业务库或发送真实邮件。
- workspace typecheck、lint、build 和 OpenAPI 生成通过；生成 JSON 与当前源码完全一致，仅新增确认 POST，申请路径仅更新说明，原生仍只公开登录／会话查询／退出。OTP／密码只写，成功只返回 reset，公开 User 仍隐藏停用理由。Drizzle 官方生成检查无 schema／迁移差异，元数据、依赖及客户端源码未变。
- 本步使用新空库 `folinel_password_reset_confirm_test_pf69sk98`，只在该库显式应用五条既有迁移；复用上一步自建本机 PostgreSQL 18.7 集群，仍只监听 127.0.0.1，关闭失败语句、参数和失败行详情输出。真实环境文件未改，不操作收费资源。
- 十一套隔离库已核验为零用户、凭据、会话、验证码和审计，恢复三条初始域名并保留五条既有迁移；测试故障约束、活动连接和 Bun HTTP 子进程均为 0。自建 PostgreSQL 已停止，日志未出现测试密码字面值、OTP 哈希、Bearer 或失败语句／行详情。`git diff --check` 通过，保留原有未提交工作，没有提交或推送。

已应用既有迁移时无需新迁移，运行 `bun run dev` 重启 API。本步骤已完成，交付后停止等待新授权；账号与用户管理仍有手机号／微信、完整认证审计及真实 SMTP／客户端／大陆网络验收，见[模块清单](remaining-work.md#当前大模块账号与用户管理)。会员与兑换码、内容和归档不在本步范围。
