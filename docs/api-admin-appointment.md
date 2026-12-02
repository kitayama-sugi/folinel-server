# 任命管理员

## 目标与边界

本文记录管理员任命：由当前超级管理员将一个已验证邮箱、未停用的普通用户从 `user` 设为 `admin`。同一个 `PATCH /api/admin/v1/users/:userId/role` 已在后续步骤加入[撤销管理员](api-admin-revocation.md)，[用户列表](api-admin-users.md)提供独立的只读查询，本节任命条件不变。不实现超级管理员变更、封禁、密码重置、批量操作或管理界面。

角色与会员独立，本接口不授予会员权益。新管理员获得明确配置的管理访问及普通目标列表／详情、停用／恢复和会话管理，不能任命管理员、管理禁用邮箱域名或操作管理员／超级管理员目标；具体范围见[当前管理契约](api-user-management.md)。首个超级管理员仍仅通过 `bun run admin:init` 初始化，原生 `/api/auth/admin/*` 继续保持关闭。

## 请求与响应

```http
PATCH /api/admin/v1/users/<userId>/role
Authorization: Bearer <token>
Content-Type: application/json
```

```json
{ "role": "admin" }
```

`userId` 是目标的内部用户 ID，不是邮箱；按路径段编码一次，保留大小写并精确匹配，长度为 1–128 个字符。任命使用字符串 `admin`；后续撤销使用 `user`，整个 PATCH 只接受这两个单角色字符串，不接受 `super_admin`、多角色数组或逗号字符串。请求中的角色表示操作意图，不作为操作者权限的依据。操作者 ID 来自服务端会话，不接受正文或查询参数中的操作者、目标覆盖字段。

成功返回 HTTP 200：

```json
{ "data": { "id": "<userId>", "role": "admin" } }
```

仅返回目标 ID 和已提交的角色，不返回邮箱、姓名、密码凭据、会话或完整 Better Auth 用户对象。所有响应使用 `Cache-Control: no-store`。

| HTTP 状态 | 行为 |
| --- | --- |
| 200 | 普通用户已任命为管理员，角色变更与成功审计均已提交。 |
| 400 | `INVALID_JSON`，请求正文无法解析。 |
| 401 | `UNAUTHORIZED`，缺少有效 Bearer 会话，或执行时会话已失效；仅 Cookie 不够。 |
| 403 | `FORBIDDEN`，操作者不是当前超级管理员、已停用、缺少权限或来自代登录；也拒绝操作自己和任何超级管理员。 |
| 404 | `USER_NOT_FOUND`，目标账号不存在；缺少路径 ID 则仍为通用 `NOT_FOUND`。 |
| 409 | `USER_ALREADY_ADMIN`，目标已是管理员；`TARGET_USER_BANNED`，普通目标已停用；或 `TARGET_EMAIL_NOT_VERIFIED`，普通目标邮箱尚未验证。均不写成功审计。 |
| 422 | `INVALID_REQUEST`，路径参数或正文不符合本步 schema。 |
| 500 | `INTERNAL_SERVER_ERROR`，数据库、库调用、审计或返回结果异常；不回显底层异常。 |

重复任命返回 409，不重复写审计。并发任命同一普通用户时，最多一次真实角色变更与一次成功审计；另一请求读取当前管理员角色后返回 409。提交时连接中断可能使结果无法确认，可以重试；已是管理员的结果表示当前角色已符合任命意图，不表示本次重试新增了审计。

## 请求流程与原子性

1. 复用管理模块的 Bearer 会话及 `management:access` 边界，再检查 Better Auth Admin 官方的 `user:set-role` 权限；该权限只授予 `super_admin`。
2. 开启 PostgreSQL `READ COMMITTED` 事务，设置 5 秒锁等待限制。按用户 ID 升序锁定操作者和目标记录，防止不同请求以反向顺序获取两条用户行锁而死锁。
3. 使用锁定后的当前操作者角色、停用状态和权限重新授权；通过绑定本次事务的 Better Auth 会话读取核对凭据、操作者 ID 和代登录状态，再检查目标角色、停用状态及邮箱验证状态。
4. 复用绑定事务连接的 `auth.api.setRole({ body: { userId, role: 'admin' }, headers })`，由官方 Admin 插件及 Drizzle adapter 更新角色，不复制其角色设置实现。仅向库传递当前 Bearer 认证头，不转发客户端 Cookie。
5. 确认库返回的目标 ID 和角色正确，再通过同一事务追加成功审计。任何异常先由 Drizzle 回滚，之后才把库的 401／403 映射为项目错误；不得在事务中吞掉角色设置异常并提交部分写入。

事务认证实例复用现有 `auth.options`，仅将 adapter 绑定到已开启的 Drizzle 事务并禁用库日志；该实例不注册新的公开路由。现有初始化命令使用同一种绑定方式，提取一个实际复用的辅助函数，不建立 DI 容器或空领域模块。

## 最小审计与保护边界

沿用 `audit_event`：`actor_user_id` 为当前内部操作者 ID，`event_type` 固定为 `user.admin_granted`，`target` 为目标内部用户 ID，`outcome` 为 `success`，ID 和时间由数据库生成。本事件语义固定表示 `user → admin`，无需存储完整请求正文或用户资料。

审计失败会同时回滚角色变化；权限不足、目标不可操作、重复请求及失败尝试不追加成功事件。保留已有域名审计，不提供审计修改／删除 API。本步没有实现哈希链或不可变归档：数据库所有者仍能修改记录，不能将当前事务审计宣称为防篡改归档。

## 第三方能力核对（2026-11-25）

核对 `apps/api/package.json`、`bun.lock`、官方文档和已安装源码／类型：Better Auth/Admin 及 Drizzle adapter 1.7.18、Drizzle ORM 0.45.2、Elysia 2.0.0-rc.3、pg 8.23.1。沿用 MIT 的 Better Auth/Elysia 和 Apache-2.0 的 Drizzle，无新增依赖：

- Admin 插件原生提供 `setRole`、权威会话读取和自定义 `user:set-role` 权限；支持任意已配置角色及多角色，但不覆盖本项目的单角色、超级管理员目标保护、普通用户资格和项目审计。
- 已安装的 `setRole` 实现经 `getAuthoritativeSessionFromCtx` 检查当前会话，再使用 `user:set-role` 授权，调用 internal adapter 更新用户。该原生路由不包含本项目审计，也不作为公开入口开放。
- Drizzle adapter 接收现有数据库对象；将其绑定到外层事务连接，可使官方库更新和项目审计同事务提交。复用已在初始化步骤验证的接入方式，再为本次角色更新验证成功、失败和真实回滚。
- `APIError` 从 `better-auth/api` 导出，已核对 `statusCode` 的 401／403；映射发生在事务回滚之后。未知错误继续交给项目通用 500，不使用库异常消息构造公开响应。
- Elysia 2 原生 `patch`、`params`、JSON `body` 及逐状态 `response` schema 提供运行时校验与 OpenAPI；不混用 v1 插件。
- Node.js 24 运行开发测试，Bun 1.4.4 运行 API；真实 PostgreSQL 使用显式隔离的测试库。React 与 Flutter 使用同一 PATCH、JSON、Bearer 及错误码；本步不修改客户端或共享类型包。

官方依据：[Better Auth Admin／Set Role](https://www.better-auth.com/docs/plugins/admin#set-user-role) · [自定义权限](https://www.better-auth.com/docs/plugins/admin#custom-permissions) · [Drizzle adapter](https://www.better-auth.com/docs/adapters/drizzle) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [Elysia 2 校验](https://next.elysiajs.com/essential/validation/)。

## 迁移与测试运行

`user.role` 和最小审计表已存在，复用 `0000`–`0004`，不新增表、迁移或元数据。若已应用该基线，只需重新加载 API；本步不连接业务库、任命真实账号、迁移业务库或发送邮件。

角色集成测试使用 `ADMIN_ROLE_TEST_DATABASE_URL`，要求 `DATABASE_URL` 与之完全相同，主机为 `127.0.0.1`、库名以 `folinel_admin_role_test_` 开头，且开始时用户和审计表为空。在该独立空库显式应用迁移后运行：

```bash
DATABASE_URL="$ADMIN_ROLE_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/admin-roles.integration.test.ts
```

测试只清理已验证隔离库中的测试审计和用户。域名测试与初始化测试继续使用各自的环境变量及不同库名前缀，必须在各自独立库运行，不得回退到开发库／生产库。

## 核心改动与使用方法

- `apps/api/src/auth/permissions.ts`：只给超级管理员增加官方 `user:set-role`；不合并原生默认管理员的全部权限。
- `apps/api/src/auth/config.ts`：提取实际复用的 `createTransactionAuth`，绑定已开启的事务与现有配置，禁用库日志；`bootstrap-super-admin.ts` 仅改为调用该辅助函数，原初始化行为不变。
- `apps/api/src/auth/admin-roles.ts`：双用户有序行锁、当前身份与目标资格检查、官方 `setRole`、成功审计和回滚后的库错误映射。
- `apps/api/src/routes/admin/index.ts`：PATCH 路径、`admin`／`user` 的正文 schema、独立权限及逐状态响应；任命返回 `admin`，OpenAPI 在本地生成。
- `apps/api/tests/admin-role-change.test.ts`：后续撤销步骤将原任命测试改为这个共用文件，当前 76 项常规行为测试（42 项任命、34 项撤销）；原先拒绝 `user` 正文的用例已改为撤销行为。`admin-roles.integration.test.ts` 当前 40 项真实库测试，其中 17 项原任命测试保持覆盖，另外 23 项验证撤销及相关回归。

在 workspace 根目录执行 `bun run dev` 或重新加载已有 API。用超级管理员的 Bearer 凭据调用上面的 PATCH。目标内部 ID 可从后续增加的[分页用户列表](api-admin-users.md)取得，也可以让测试用户从自己的 `/api/auth/get-session` 响应只提取 `user.id`，不记录包含凭据的整个会话响应。任命完成后，目标已有 Bearer 会话调用 `/api/admin/v1/me` 应返回 `admin`；不能借此访问禁用域名配置、用户列表或继续任命他人。

## 验证结果（2026-11-25）

以下是任命步骤完成时的历史结果；当前撤销及完整回归见[撤销步骤](api-admin-revocation.md)。

- 先用新增行为测试确认未注册的 PATCH 返回 404，再实现接口。相关 63 项测试通过；Node.js 24.22.1 下常规完整测试 189 项通过，39 项独立数据库测试默认跳过。
- 三套新建的独立 PostgreSQL 18.7 数据库显式应用 `0000`–`0004`：管理员任命 17 项、初始化回归 7 项、域名／审计回归 15 项分别通过，合计覆盖当前全部 228 项测试。真实验证两位操作者并发、角色／审计失败回滚、库更新后抛出 403 的回滚、失效会话及受保护目标。
- 在 Bun 1.4.4 的本机临时 HTTP 服务中验证全部 200／400／401／403／404／409／422／500 状态；审计失败确实恢复普通角色，修复后只有一条成功审计。目标旧会话读取当前 `admin` 角色，但不能任命他人或管理域名；原生角色路由仍为 404。
- workspace `typecheck`、`lint`、`build`、OpenAPI 生成及 `git diff --check` 通过。生成契约仅允许 PATCH 的 `admin` 角色，不公开原生管理路径；Drizzle 生成检查没有 schema 差异，不新增迁移或元数据。
- 系统没有 PostgreSQL 工具，先前临时工具目录也已不存在；只在 `/tmp/opencode/` 安装了临时测试用 `@embedded-postgres/linux-x64` 18.7.0-beta.19。版本及 NPM 完整性信息已核对，安装阶段不运行脚本，检查所有链接均在包内后才调用官方链接恢复工具。workspace 依赖没有变化，API 不依赖该临时二进制包。
- 核对代码与固定错误响应没有新增敏感日志。未修改管理界面、真实环境文件或业务库，也未发送邮件。三套测试库清理为零账号／会话／验证码／审计、三条初始域名规则和五条迁移；临时 HTTP 与 PostgreSQL 服务均已停止。
