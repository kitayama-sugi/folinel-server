# 已登录修改自己的密码

> 本文记录先行改密码小步骤（844 项当时完整回归）；本轮后续停用／恢复、详情／组合筛选和会话管理已全部完成，当前 983 项回归及模块状态见[用户管理](api-user-management.md)和[会话管理](api-session-management.md)。

## 目标与已确认边界（2026-11-26）

用户确认：三角色只修改自己的密码，必须验证当前密码，不额外要求近期登录或邮件验证码；成功保留当前原 Bearer，撤销其它会话。账号必须已验证、未停用且非代登录。已有禁用邮箱域名不拦截，不改变用户 ID、邮箱、角色或验证／停用状态。

本轮还确认了管理员仅管理普通用户、停用必填原因／手动恢复、只读详情字段、组合筛选和本人／后台会话管理；这些记录在 [模块清单](remaining-work.md)，不是本步同时实施范围。先只完成改密码接口，不实现找回密码确认、不修改客户端、不提前开放管理员权限或原生入口。

## 请求与响应

```http
PATCH /api/v1/account/password
Authorization: Bearer <当前签名令牌>
Content-Type: application/json

{ "currentPassword": "<当前密码>", "newPassword": "<新密码>" }
```

currentPassword 为 1–128 字符，newPassword 沿用 8–128 字符；密码不自行去空白或转大小写。只接收当前密码和新密码，不接收用户 ID、角色或会话撤销选项。Cookie 单独不能替代 Bearer。新密码仍与当前密码等效时返回 409，不能借旧会话给没有密码的账号创建凭据。

成功为 `200 { data: { changed: true } }`。原 Bearer 继续使用，不返回密码、哈希、Cookie、新 token 或用户详情。密码、其它会话撤销及 user.password_changed 审计同一 PostgreSQL 事务提交后才返回；会话使用库产生的令牌，不自行生成或解析协议。

| HTTP | 项目错误 |
| --- | --- |
| 400 | INVALID_JSON；INVALID_CURRENT_PASSWORD：当前密码不正确。 |
| 401 | UNAUTHORIZED：缺少、无效、过期或已撤销的会话。 |
| 403 | FORBIDDEN：停用／代登录；EMAIL_NOT_VERIFIED：尚未验证邮箱。 |
| 409 | PASSWORD_UNCHANGED：新密码仍等效于当前密码；PASSWORD_NOT_SET：当前账号没有密码凭据。 |
| 422 | INVALID_REQUEST：正文、字段类型或长度无效，不回显输入。 |
| 429 | RATE_LIMITED，带整数秒 Retry-After。 |
| 500 | INTERNAL_SERVER_ERROR：库、数据库或保存／身份结果异常，不回显底层错误。 |

所有项目响应 Cache-Control: no-store。同用户每进程每 60 秒最多 5 次格式有效且符合账号资格的尝试；错误密码、成功及 SQL 失败均计入。格式无效／无会话／资格拒绝不消耗点数。这不是跨用户、跨进程总流量限制。

## 依赖与能力核对

2026-11-26 核对现有 Better Auth／Drizzle adapter 1.7.18、Elysia 2.0.0-rc.3、@elysia/openapi 2.0.0-rc.1、Drizzle ORM 0.45.2、pg 8.23.1、Zod 4.6.7、rate-limiter-flexible 11.5.0；Bun 1.4.4 运行服务，Node.js 24.22.1 运行工具。不新增应用依赖、表或迁移。

- 复用官方 changePassword，库验证当前密码、校验新密码并负责 scrypt 哈希和 credential 更新。sensitiveSessionMiddleware 强制查服务端会话，但不是 freshSessionMiddleware；本步不解除更换邮箱的 15 分钟要求。
- 锁定源码中的 revokeOtherSessions:true 会删除全部旧会话并新建一个，不能当作“保留原 token”。项目固定传 false，随后用官方 adapter 的条件删除保留当前会话 ID；与已有邮箱变更相同，不让客户端决定撤销策略。
- 官方 revokeOtherSessions 枚举默认最多 100 条，不足以保证任意数量旧会话均撤销。沿用官方 adapter 的条件 deleteMany 并核对数据库无残留，不复制会话生成或令牌算法；当前没有 OAuth／secondary storage，未来接入时须重新核对关联撤销 hook。
- 当前库的账号更新 hook 拒绝写入时，不能只凭成功对象确认密码已保存。项目观察仅一次当前 credential 更新，读取结果并用库核验新密码生效；身份、原会话及其它用户不作为客户端参数。
- 原生密码登录先读取／验证哈希再创建会话，未与项目改密码取得同一用户锁。为避免在途旧密码登录绕过其它会话撤销，公开密码登录也绑定事务并先锁定同一用户，再由官方 handler 完成登录；成功／错误契约及三个原生白名单不变。只解析官方支持的 JSON 和校验必要字段，不手写密码验证或登录流程；失败响应回滚后再返回。
- 锁定版本的原生内存限流是模块级共享 Map；事务认证实例仍使用官方 handler 和同一存储，不每次重置限流，也不改为自写限流。原生限流返回库契约，不强行包装；锁失败的前置异常仍由项目统一脱敏。
- PostgreSQL 外层事务、用户／当前会话行锁和五秒锁等待；密码、撤销和审计原子提交。提交明确失败恢复旧密码和会话；提交确认断线仍可能结果不确定，不宣称取消已在执行的业务请求。

依据：[邮箱密码更新](https://www.better-auth.com/docs/authentication/email-password#update-password) · [会话管理](https://www.better-auth.com/docs/concepts/session-management) · [数据库 hooks](https://www.better-auth.com/docs/concepts/database#database-hooks) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [PostgreSQL 行锁](https://www.postgresql.org/docs/18/explicit-locking.html#LOCKING-ROWS) · [Elysia 2 测试](https://next.elysiajs.com/patterns/unit-test.md)。以当前源码、类型及项目行为测试为准，不混用 v1 插件。

## 请求流程

1. 校验密码字段与 Bearer，使用绑定事务的库查询实际会话；锁定用户与当前会话并重新检查账号及归属。
2. 消耗成熟限流点数，读取仅一个当前 credential；调用官方 changePassword，限定更新目标与字段。
3. 核验库成功结果、保存的新哈希／新密码和新旧密码是否仍等效；失败时回滚，不发放新会话。
4. 条件删除其它会话，检查当前原会话仍有效、用户非密码信息不变且其它会话无残留。
5. 写入 user.password_changed 成功审计，确认事务提交后返回 changed:true。日志及审计不包含密码、哈希或 token。

## 验证与运行

先写成功及错误当前密码的真实库测试复现路由未实现，再补三角色、旧会话无近期限制、禁用域名、无凭据／停用／未验证／代登录、参数／限流、并发修改、110 个其它会话、跨账号输入、库拒绝保存／SQL／审计失败恢复及公开原生入口不可绕过。登录与改密码并发必须证明旧密码不能在撤销后创建遗漏会话，并验证新密码登录和原生共享限流。

只使用 PASSWORD_CHANGE_TEST_DATABASE_URL，必须等于 DATABASE_URL，主机 127.0.0.1，库名匹配 folinel_password_change_test_[a-z0-9_]+，不带查询参数。先显式在隔离空库应用既有 0000–0004；SMTP 使用替身，绝不真实发信。

```bash
DATABASE_URL="$PASSWORD_CHANGE_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/password-change.integration.test.ts
```

已有五条迁移无需新迁移；完成后在 workspace 根目录用 bun run dev 重启 API。本轮其它三组已按用户后续授权完成，见上方当前契约；找回密码确认后来另行获准并补齐，见[确认说明](api-password-reset-confirm.md)，不与本接口保留当前 Bearer 的策略混淆。

### 核心文件

- `apps/api/src/routes/account/password.ts`、`password-model.ts`：当前账号 PATCH、密码只写字段、逐状态响应与 OpenAPI；在 `account/index.ts` 下组合。
- `apps/api/src/auth/password-change.ts`：当前用户／会话锁、资格及成熟限流、官方密码更新范围核验、保留原会话的条件撤销、结果及成功审计。
- `apps/api/src/auth/config.ts`：公开密码登录同用户锁／事务保护；仍由官方 handler 处理原生校验、密码验证、会话和限流，不公开新增原生入口。
- `apps/api/tests/password-change.test.ts`、`password-change.integration.test.ts`：接口与真实库行为；`fixtures/password-change-server.ts` 仅在显式隔离库启动本机 Bun HTTP 测试服务。

### 实际结果（2026-11-26）

- 两项先行真实库测试按预期失败（路径 404）；实现后本步 **43 项隔离库通过**，覆盖三角色、旧会话无新鲜度限制、禁用域名、账号资格／归属、参数／限流、并发修改、110 个其它会话完整清理和新旧密码生效。
- 并发测试先复现原生登录未持有同用户锁；增加事务登录后，通过 NOWAIT 真正验证锁被持有，并证明先开始的旧密码登录会话被后续修改撤销，新密码登录成功。暂停点通过官方 session create hook 注入，不依赖未公开 hook 队列或放宽测试超时。
- 保存拒绝和真实 SQL、其它会话删除失败／漏删、审计约束及 COMMIT 延迟唯一约束失败均验证恢复旧密码、会话和审计；官方 account update hook 测试断言已到保存阶段，避免注入阶段提前失败误判。
- 独立 Bun HTTP 进程验证 PATCH、新旧密码登录、原 Bearer 不变及其它会话失效；项目错误／成功都不附加新 Cookie 或 token，不使用真实 SMTP。
- 常规完整测试 **521 项通过**；九组隔离库分别显式运行、至多两组并行，共 **323 项通过**：

  | 隔离库行为 | 测试数 |
  | --- | ---: |
  | 已登录改密码 | 43 |
  | 找回密码申请 | 40 |
  | 注册密码归属 | 55 |
  | 首个超级管理员初始化 | 7 |
  | 禁用邮箱域名管理 | 15 |
  | 管理员任免 | 40 |
  | 分页／邮箱精确用户查询 | 35 |
  | 更换邮箱申请 | 47 |
  | 更换邮箱确认 | 41 |

  合计 **844 项通过**，本步契约单测 33 项、OpenAPI 9 项包含在常规测试中。没有放宽断言或修改测试超时；Bun 1.4.4／Node.js 24.22.1。
- workspace typecheck、lint、build、OpenAPI 生成通过，Drizzle 官方差异检查无 schema／迁移变化，生成元数据不变。本步不修改客户端、业务库或真实环境文件，不新增应用依赖、迁移或收费资源。
- 九套自建隔离库已恢复零用户、凭据、会话、验证码和审计，保留三条初始域名及五条既有迁移；故障约束与测试库活动连接均为 0。HTTP 子进程已退出，自建 PostgreSQL 已停止。日志核对未出现密码字面值、密码／OTP 哈希、认证头或失败语句／行详情；git diff --check 通过，所有变更未提交／推送。

改密码小步骤完成后曾停止等待确认；用户后续已明确授权并完成剩余三组 API，不重复扩展完整后台。找回密码确认重置仍不在本轮范围。当前不保证提交确认断线可确定结果、不取消正在执行的业务请求，不将 IP／User-Agent 当作设备身份，也不宣称已接入 OAuth、完整认证审计或设备数量限制。
