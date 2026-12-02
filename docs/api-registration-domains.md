# 注册邮箱域名限制与管理配置

`POST /api/v1/auth/register` 接收 `{ email, password }`，申请只校验并丢弃密码。请求通过邮箱格式校验后，服务端将域名规范化为小写 ASCII／Punycode、去掉 DNS 根点，再用完整域名及其父域名查询数据库。命中当前禁用规则时，在生成官方 OTP 和发码之前返回 HTTP 403；重发和项目确认接口复用同一检查。

```json
{
  "error": {
    "code": "EMAIL_DOMAIN_BLOCKED",
    "message": "此邮箱域名暂不支持注册，请使用其他邮箱。"
  }
}
```

例如 `user@sub.outlook.com` 命中 `outlook.com`，`user@notoutlook.com` 则继续注册。读取规则失败时，返回项目通用的 HTTP 500，并停止本次注册。已有已验证账号仍可密码登录，但不能借注册覆盖密码；未验证账号的申请、重发和确认仍受当前域名规则限制。更换邮箱申请／确认同样复用域名查询。[找回密码申请](api-password-reset-request.md)与[确认](api-password-reset-confirm.md)只检查已有、已验证且未停用账号，已有禁用域名不拦截。 [注册确认与密码归属](api-registration-password.md)

`blocked_email_domain` 以规范化的小写 ASCII 域名为主键。新数据库由迁移写入 `outlook.com`、`hotmail.com` 和 `live.com` 三条初始规则，服务端每次注册读取当前规则。当前提供下面的超级管理员查询、新增和逐条删除接口。

2026-11-24 核对现有 Better Auth 1.7.18、Elysia 2.0.0-rc.3 和 Drizzle ORM 0.45.2。Better Auth 提供通用 hook，项目的域名列表、子域名匹配和项目错误响应需要由业务层定义。注册修正后由 Elysia 校验输入、注册服务在事务内检查域名，认证白名单覆盖原生路由的访问边界。Drizzle 的 `inArray` 用参数化的 `IN` 查询匹配完整域名和父域名。React 与 Flutter 可用相同的 HTTP 状态和错误码处理结果。 [Better Auth Hooks](https://www.better-auth.com/docs/concepts/hooks) · [Drizzle 查询操作符](https://orm.drizzle.team/docs/operators#inarray)

## 管理端只读查询

`GET /api/admin/v1/blocked-email-domains` 使用 `Authorization: Bearer <token>`，无请求正文，不提供筛选或分页。接口返回数据库中当前配置的全部规则，按域名升序排列；只返回 `domain`，不展开所有可能命中的子域名，也不读取用户资料、密码凭据或验证码。

```json
{
  "data": [
    { "domain": "hotmail.com" },
    { "domain": "live.com" },
    { "domain": "outlook.com" }
  ]
}
```

| HTTP 状态 | 行为 |
| --- | --- |
| 200 | 超级管理员获得列表；没有规则时返回 `{ "data": [] }`。 |
| 401 | `UNAUTHORIZED`，缺少有效 Bearer 会话；仅携带 Cookie 也不能访问。 |
| 403 | `FORBIDDEN`，普通用户、管理员、停用账号、代登录会话，或当前角色缺少所需权限。 |
| 500 | `INTERNAL_SERVER_ERROR`，会话或规则查询失败；不回显底层异常，也不伪装为空列表。 |

先复用 `/api/admin/v1` 的会话和 `management:access` 边界，再检查独立的 `blockedEmailDomain:list` 权限，仅授予 `super_admin`。角色取自 Better Auth 本次读取的 PostgreSQL 用户记录，忽略客户端声明的角色。每次请求重新读取规则，响应使用 `Cache-Control: no-store`。接口没有数据写入、邮件发送或管理员任免行为。

### 查询功能的依赖核对

2026-11-24 核对仓库现有 Better Auth/Admin 1.7.18、Elysia 2.0.0-rc.3、Drizzle ORM 0.45.2、pg 8.x、Bun 1.4.4 和 Node.js 24。本步不新增依赖、数据库表或迁移：

- Better Auth Admin 原生支持自定义资源／动作和 server-only `userHasPermission({ body: { role, permissions } })`，复用会话及权限实现；它不提供本项目的域名规则查询，需要补充最小业务读取。
- Elysia 2 的路由 `beforeHandle` 在模块 `derive` 之后运行，可以拒绝请求并跳过查询处理器；不混用 Elysia v1 插件。
- Drizzle 用部分字段 `select` 和 `orderBy(asc(...))` 生成只读 SQL，复用当前 PostgreSQL 驱动，不手写数据库客户端。
- React 和 Flutter 均按 OpenAPI 调用同一个 Bearer 接口；本步不修改管理界面。

官方依据：[Better Auth Admin 自定义权限](https://www.better-auth.com/docs/plugins/admin#custom-permissions) · [Elysia 2 生命周期](https://next.elysiajs.com/essential/life-cycle/) · [Drizzle Select](https://orm.drizzle.team/docs/select#order-by)。

## 管理端新增禁用规则

新增步骤实现 `POST /api/admin/v1/blocked-email-domains`，使用 Bearer 会话和仅超级管理员拥有的 `blockedEmailDomain:create` 权限，不接入界面。删除接口在下一独立步骤实现，见下文。

```json
{ "domain": "example.com" }
```

请求只读取 `domain`。操作者 ID 来自当前服务端会话，不接受客户端提供的角色或审计操作者。域名输入最多 1024 个字符：去除首尾空白，用 Node.js `domainToASCII` 转为小写 ASCII／Punycode，去掉一个 DNS 根点，再用 Zod `hostname` 校验规范化结果；结果最多 253 个字符且至少有两个标签。拒绝 URL、邮箱、路径、端口、IP、百分号转义、通配符、空标签和非法标签。不查询 DNS，也不检查域名是否已注册。注册侧复用同一规范化方式，避免 Unicode、Punycode 和 DNS 根点表示绕过禁用规则。

成功返回 HTTP 201：

```json
{ "data": { "domain": "example.com" } }
```

| HTTP 状态 | 行为 |
| --- | --- |
| 201 | 新规则和配置变更审计均已提交。 |
| 400 | `INVALID_JSON`，JSON 正文无法解析。 |
| 401 | `UNAUTHORIZED`，缺少有效 Bearer 会话。 |
| 403 | `FORBIDDEN`，当前账号没有新增配置权限、已停用，或会话来自代登录。 |
| 409 | `EMAIL_DOMAIN_ALREADY_BLOCKED`，规范化后的域名已存在，不再写入审计。 |
| 422 | `INVALID_REQUEST`，请求结构错误；或 `INVALID_EMAIL_DOMAIN`，域名格式无效。 |
| 500 | `INTERNAL_SERVER_ERROR`，数据库、权限检查或审计写入失败，不回显底层异常。 |

事务使用 PostgreSQL `READ COMMITTED`，锁定操作者用户记录，再次核对当前角色、停用状态和权限，防止 HTTP 鉴权之后发生角色变化。锁等待最多 5 秒，超时按通用 500 处理，不继续写入。用 Drizzle `onConflictDoNothing` 和域名主键处理同域名并发；只在实际插入成功后记录审计。重复或并发请求最多新增一条规则及一条成功审计。审计失败则整个事务回滚；提交时连接中断可能使客户端无法确认结果，可通过 GET 查询并重试，重试命中已有规则时返回 409。

### 最小审计记录与保护边界

`audit_event` 表支撑最小配置变更记录：UUID `id`、服务端 `actor_user_id`、由业务固定的 `event_type`（新增为 `blocked_email_domain.created`，删除为 `blocked_email_domain.deleted`）、规范化域名 `target`、`outcome`（`success`）和数据库生成的 `created_at`。操作者使用内部用户 ID，不保存邮箱、密码、会话凭据或请求正文；外键禁止通过删除用户级联删除审计。

本步不提供审计查询、修改或删除 API，不记录所有认证事件或失败尝试，不实现日志平台、哈希链或 OSS 归档。审计表开启 RLS，并通过工具生成的自定义迁移撤销六张项目表对 `PUBLIC` 和存在的 Supabase 客户端角色的表权限，保留服务端数据库账号访问；不修改平台系统表或默认授权设置。普通 PostgreSQL 没有 Supabase 角色时跳过对应授权语句。

这不是防篡改归档：数据库所有者及有写权限的运维人员仍可修改记录。不可变归档尚未实现，归档前的保护窗口未闭合，不能宣称审计已防篡改。

### 新增功能依赖核对（2026-11-24）

复用现有 Better Auth/Admin 1.7.18、Zod 4.6.7、Drizzle ORM 0.45.2、Drizzle Kit 0.31.10 和 pg 8.x，不新增运行时依赖。Bun 1.4.4 运行 API，Node.js 24 运行开发工具，PostgreSQL 使用当前项目的普通 SQL 能力。

- Better Auth Admin 的自定义权限满足本次授权；官方 Infrastructure Audit Logs 采集认证事件并连接独立基础设施，不覆盖本项目的域名配置与本地事务，不引入该平台。也不把事务提交后执行的认证库 after hook 当作原子审计。
- Zod `hostname` 和 Node.js 24 的 `domainToASCII` 提供格式校验与 IDNA 转换；补充最小业务约束以排除 URL 片段、IP 和单标签名称，不手写域名或 Punycode 算法。
- Drizzle 原生支持 PostgreSQL 事务、行锁、冲突忽略和 `returning`，用于规则与审计的原子写入；schema 与自定义权限迁移均使用官方 `generate` 命令生成，不手改元数据。
- Elysia 2 的请求校验在 `derive` 之前运行，父级错误钩子优先于局部钩子；统一错误边界需区分 JSON 解析、请求校验和响应校验，后者仍返回通用 500。
- React／Flutter 使用同一个 OpenAPI JSON 请求、Bearer 头和错误码；本步不修改客户端代码。

官方依据：[Better Auth 审计日志](https://better-auth.com/docs/infrastructure/plugins/audit-logs) · [Zod 字符串格式](https://zod.dev/api#string-formats) · [Node.js 24 IDNA](https://nodejs.org/docs/latest-v24.x/api/url.html#urldomaintoasciidomain) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [Drizzle 自定义迁移](https://orm.drizzle.team/docs/kit-custom-migrations) · [Elysia 2 错误处理](https://next.elysiajs.com/patterns/error-handling/)。

### 本步代码、运行与验证

- `apps/api/src/auth/permissions.ts`：声明独立的 `blockedEmailDomain:list` 和 `create`，只授予超级管理员，不扩大普通管理员权限。
- `apps/api/src/routes/admin/index.ts`：复用模块 Bearer 会话检查和新增权限，传递服务端操作者 ID；按业务结果返回 201／403／409／422，响应 schema 同时生成 OpenAPI。
- `apps/api/src/auth/email-domain-validation.ts`：复用 Node.js IDNA 转换和 Zod 校验；注册匹配也使用同一个域名规范化函数。
- `apps/api/src/auth/email-domain-policy.ts`：事务内重新授权、插入规则和成功审计；查询继续只返回升序排列的 `domain`。
- `apps/api/src/db/postgres/schema.ts` 和 `apps/api/drizzle/0003_configuration_audit.sql`：最小配置审计表及限制删除的操作者外键；`0004_server_only_table_access.sql` 收紧六张应用表的客户端权限。迁移及元数据由 Drizzle 工具生成。
- `apps/api/src/app.ts`：JSON 解析失败返回固定 400，请求校验失败返回固定 422；响应校验和未知异常仍为脱敏的 500。
- `apps/api/tests/admin-email-domain-create.test.ts`：45 项新增接口行为测试，替换会话及 PostgreSQL 驱动，保留实际权限判断和 Drizzle SQL／事务处理。真实数据库测试现在统一位于 `admin-email-domains.integration.test.ts`，原有 7 项新增／权限测试与后续 8 项删除测试在同一隔离库顺序运行，避免不同测试文件并行清理彼此的记录。

新增步骤验证时，业务库仅应用 `0000`–`0002`；代理没有迁移或清空业务库。当前新增和删除都依赖已有 `0003`／`0004`，删除步骤不生成新迁移。若开发者尚未应用这两条迁移，先确认 `DATABASE_URL`，在 workspace 根目录显式执行：

```bash
bun run --cwd apps/api db:migrate
bun run dev
```

迁移新增审计表并撤销客户端表权限，保留现有账号和域名规则；不需要重建数据库或重新初始化超级管理员。若 API 已运行，迁移后重启。通过 `POST /api/auth/sign-in/email` 登录，取响应头 `set-auth-token`，再用 `Authorization: Bearer <token>` 和 `Content-Type: application/json` 发送上面的 POST 正文；不要将密码或凭据贴入日志、URL 或聊天。

### 独立 PostgreSQL 测试

常规 `bun run test` 默认跳过真实数据库测试。域名接口测试只允许显式设置 `EMAIL_DOMAIN_TEST_DATABASE_URL`，主机必须为 `127.0.0.1`，数据库名必须以 `folinel_email_domain_test_` 开头，且 `DATABASE_URL` 必须与该变量完全相同。先在该独立空库显式应用迁移，再运行：

```bash
DATABASE_URL="$EMAIL_DOMAIN_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/admin-email-domains.integration.test.ts
```

测试启动时要求用户和审计表为空，域名表恰好为三条初始规则。每项测试结束后清理测试记录，并恢复测试中删除的初始规则；这些恢复操作只存在于已确认的隔离库测试，不会在 API 启动时执行。禁止指向开发库或生产库。原初始化测试使用另一组变量及 `folinel_bootstrap_test_` 库名前缀，应在另一个独立库单独运行。测试不真实发信。

后续[管理员任免测试](api-admin-revocation.md#迁移与测试运行)使用 `ADMIN_ROLE_TEST_DATABASE_URL` 和 `folinel_admin_role_test_` 前缀的另一独立库；[用户查询测试](api-admin-users.md#数据库与测试运行)使用 `ADMIN_USER_TEST_DATABASE_URL` 和 `folinel_admin_user_test_` 前缀的独立库。各测试模块不能共享正在清理的同一业务库。审计表现在同时承载 `user.admin_granted`／`user.admin_revoked` 事件，其目标是内部用户 ID；本节域名事件的目标仍为规范化域名，原有记录不会改变，用户查询不增加成功审计。

### 新增步骤验证结果（2026-11-24）

- Node.js 24.22.1 下常规完整测试：99 项通过，14 项独立数据库测试默认跳过。两组真实 PostgreSQL 测试分别在独立库显式运行，新增域名 7 项、超级管理员初始化回归 7 项均通过；合计覆盖当时全部 113 项测试。
- 临时 PostgreSQL 18.7 在两套独立库应用 `0000`–`0004`。验证不同操作者并发唯一插入、审计失败真实回滚和鉴权后的角色降级；权限迁移同时核对普通 PostgreSQL 无客户端角色和模拟 Supabase 客户端角色的分支。
- 在 Bun 1.4.4 中启动仅监听本机的临时 HTTP 服务，使用隔离库测试账号验证 POST 201／409／422／400／401／403 及 GET 200，确认一条规则对应一条审计；未使用真实账号凭据或发送邮件。
- workspace 的 `typecheck`、`lint`、`build` 和 OpenAPI 生成均通过。生成契约保留 GET／POST 及全部声明的状态码；Drizzle 再次生成检查未发现 schema 差异，`git diff --check` 通过。
- API 源码没有输出请求正文、底层异常、密码、验证码、token 或 Cookie 的日志。未修改管理界面、迁移业务库或清理真实环境文件。隔离库测试记录已清理，保留三条初始域名规则，临时 HTTP 和 PostgreSQL 服务均已停止。

## 管理端删除禁用规则

本步骤只新增 `DELETE /api/admin/v1/blocked-email-domains/:domain`，使用 Bearer 会话和独立的 `blockedEmailDomain:delete` 权限，仅授予 `super_admin`。不接入管理界面、管理员任免、批量删除或审计查询。

```http
DELETE /api/admin/v1/blocked-email-domains/example.com
Authorization: Bearer <token>
```

没有请求正文，资源域名放在路径中。React 可用 `encodeURIComponent(domain)` 构造路径段，Flutter 可用 `Uri` 的 `pathSegments`；只编码一次，不传递角色、操作者 ID 或凭据到 URL。复用 Elysia 的路径参数解析，业务层不再手动 URI 解码；非法转义、编码后的路径分隔符和重复编码不能绕过已有域名校验。域名规范化和长度限制与 POST 相同。

成功返回 HTTP 200，表示精确匹配的规则已删除，且成功审计已提交：

```json
{ "data": { "domain": "example.com" } }
```

| HTTP 状态 | 行为 |
| --- | --- |
| 200 | 精确匹配的规则和成功删除审计已在同一事务提交。 |
| 401 | `UNAUTHORIZED`，缺少有效 Bearer 会话；仅携带 Cookie 也不能删除。 |
| 403 | `FORBIDDEN`，当前账号没有删除权限、已停用，或会话来自代登录。 |
| 404 | `EMAIL_DOMAIN_NOT_BLOCKED`，规范化后的域名没有独立规则，不写入审计；没有域名路径段则仍为通用 `NOT_FOUND`。 |
| 422 | `INVALID_REQUEST`，路径参数不符合 schema；或 `INVALID_EMAIL_DOMAIN`，域名格式无效。 |
| 500 | `INTERNAL_SERVER_ERROR`，数据库、权限检查、锁等待或审计失败，回滚本次事务且不回显底层异常。 |

删除只匹配一个规范化域名，不展开或级联删除子域名规则。例如只有 `example.com` 时，删除 `sub.example.com` 返回 404，父域名规则仍生效；若两个规则都存在，删除 `example.com` 不会删除 `sub.example.com`。三条初始域名不是永久保护规则，也允许超级管理员逐条删除；它们只由初始化迁移写入，服务启动不会重新补回。

事务内沿用新增功能的操作者行锁、当前角色／停用状态／权限检查、`READ COMMITTED` 和 5 秒锁等待限制。Drizzle 用带主键条件的 `delete(...).where(...).returning(...)` 返回实际删除的行；没有返回行就按不存在处理，不先查询后删除。只有真实删除成功才插入 `blocked_email_domain.deleted`、规范化域名、内部操作者 ID、`success` 和数据库时间。审计失败会恢复被删除的规则，已有新增审计始终保留。

同一条已有规则的两个并发删除请求只有一个返回 200 并写入一次删除审计，另一个返回 404。重复删除仍保持资源不存在，不重复写审计；DELETE 的幂等性指最终状态一致，不要求每次响应状态相同。提交时连接中断仍可能导致结果无法确认，应通过 GET 查看当前规则再决定是否重试。后续注册读取删除后的规则，但独立的父／子域名规则仍需匹配；不修改已有账号或会话。

### 删除功能依赖核对（2026-11-24）

核对 `apps/api/package.json`、`bun.lock` 和已安装类型，沿用 Better Auth/Admin 1.7.18（MIT）、Elysia 2.0.0-rc.3（MIT）、Drizzle ORM 0.45.2（Apache-2.0）、pg 8.23.1 和 Zod 4.6.7。不新增依赖、数据库表或迁移：

- Better Auth Admin 的自定义动作和 server-only `userHasPermission` 满足删除授权；它不管理本项目的域名规则或事务审计，仅补充必要的业务服务，不开放原生 `/api/auth/admin/*`。
- Elysia 2 原生支持 `.delete`、动态路径参数和 `params` 校验；已在 Bun 1.4.4 中探测百分号编码、Unicode、路径分隔符和非法转义的解析结果，不混用 v1 插件或手写 URI 解析器。
- Drizzle 原生支持 PostgreSQL 的条件删除、部分字段 `returning` 和事务回滚；PostgreSQL `READ COMMITTED` 下，竞争删除会等待在先事务，再跳过已删除的行，不需要另写分布式锁或先查存在性。
- 现有审计表的 `event_type` 是文本，可直接保存删除事件；复用 `0003`／`0004` 的审计表及访问边界，不修改 Drizzle 元数据。
- React 和 Flutter 都按同一 OpenAPI 路径、Bearer 头和状态码调用；本步不改客户端，实际兼容性通过 Node.js 24 常规测试、Bun 请求和显式隔离的 PostgreSQL 测试验证。

官方依据：[Better Auth 自定义权限](https://www.better-auth.com/docs/plugins/admin#custom-permissions) · [Elysia 2 路由](https://next.elysiajs.com/essential/route/) · [Drizzle Delete／Returning](https://orm.drizzle.team/docs/delete#returning) · [PostgreSQL READ COMMITTED](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-READ-COMMITTED)。

### 删除步骤代码与使用

- `apps/api/src/auth/permissions.ts`：只为超级管理员增加 `blockedEmailDomain:delete`。
- `apps/api/src/routes/admin/index.ts`：DELETE 的路径 schema、权限检查、响应和 OpenAPI；只将路径域名及服务端操作者 ID 传给服务。
- `apps/api/src/auth/email-domain-policy.ts`：新增 `deleteBlockedEmailDomain`；新增和删除共用事务内的操作者授权函数，保留各自的独立权限，删除时只追加成功审计。
- `apps/api/tests/admin-email-domain-delete.test.ts`：47 项常规行为测试，验证 URI 输入、权限不可绕过、精确删除、重复请求、审计和失败回滚；`admin-email-domains.integration.test.ts` 验证真实数据库提交与并发，保留已有新增回归。
- `docs/api/openapi.json`：由 `bun run api:generate` 更新路径 `/api/admin/v1/blocked-email-domains/{domain}`，无请求正文。

已应用 `0000`–`0004` 时无需迁移，只需重启 API 或让开发模式重新加载。使用超级管理员登录得到的 Bearer token 调用上面的 DELETE，再用 GET 查询当前列表。`0003`／`0004` 尚未应用时按前面的迁移说明操作；本步不连接业务库、删除真实规则、清库或发送邮件。审计保护边界仍见上文，本步没有实现防篡改归档。

### 删除步骤验证结果（2026-11-24）

- 先用新增行为测试确认未实现的 DELETE 返回 404，再实现接口；最终相关 109 项测试通过，常规完整测试 146 项通过、22 项独立数据库测试默认跳过。
- 临时 PostgreSQL 18.7 的两套独立库显式应用 `0000`–`0004`：域名／审计 15 项、超级管理员初始化回归 7 项分别通过。删除的 8 项真实数据库测试覆盖审计保留、精确匹配、注册重新放行、初始规则删除、Unicode／重复删除、不同操作者并发、审计失败回滚，以及鉴权后的角色降级和停用。
- 在 Bun 1.4.4 的仅本机临时 HTTP 服务中验证 DELETE 200／404／422／401／403；Unicode 路径正确匹配 Punycode，重复删除没有新增审计，独立子域名规则及原有新增审计保留。
- workspace 的 `typecheck`、`lint`、`build` 和 OpenAPI 生成通过，生成契约包含 DELETE 资源路径及完整的 200／401／403／404／422／500 响应，且没有请求正文。Drizzle 生成检查确认没有 schema 差异，本步没有新迁移或元数据修改。
- 代码与错误响应核对未发现新增敏感日志，未修改管理界面、依赖、真实环境文件或业务库。测试记录已清理，两套隔离库均恢复为三条初始规则、五条迁移和零账号／会话／验证码／审计记录；临时 HTTP 与 PostgreSQL 服务均已停止。
