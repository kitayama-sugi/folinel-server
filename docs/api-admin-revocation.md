# 撤销管理员

## 目标与边界

本步扩展已有 `PATCH /api/admin/v1/users/:userId/role`：超级管理员可以将当前管理员从 `admin` 设为 `user`。任命仍使用 `{ "role": "admin" }`，原有[任命条件](api-admin-appointment.md)不变；本步新增 `{ "role": "user" }`，不允许设置 `super_admin`、多角色或操作自己及任何超级管理员。

允许撤销已停用、邮箱未验证的管理员，避免这些状态妨碍收回权限；不会解除停用、验证邮箱、修改密码、删除账号或授予会员权益。普通管理员不能撤销自己或他人的管理员角色。[用户管理](api-user-management.md)已另行提供只读查询及停用／恢复，不扩大本任免接口的目标权限。仍不接入管理界面或批量任免。

## 请求与响应

```http
PATCH /api/admin/v1/users/<userId>/role
Authorization: Bearer <token>
Content-Type: application/json
```

```json
{ "role": "user" }
```

`userId` 为目标内部用户 ID，长度 1–128，按路径段编码一次、保留大小写精确匹配，不使用邮箱标识。正文的 `role` 只是操作意图；操作者 ID 与权限来自服务器会话和当前 PostgreSQL 记录，额外正文／查询参数不能覆盖操作者或路径目标。整个 PATCH 的角色白名单扩展为字符串 `admin`／`user`，不接受数组或逗号分隔角色。

成功返回 HTTP 200，且所有管理响应使用 `Cache-Control: no-store`：

```json
{ "data": { "id": "<userId>", "role": "user" } }
```

| HTTP 状态 | 撤销行为 |
| --- | --- |
| 200 | 当前管理员已改为普通用户，角色与成功审计均已提交。 |
| 400 | `INVALID_JSON`，正文无法解析，不回显正文。 |
| 401 | `UNAUTHORIZED`，缺少有效 Bearer 会话，或事务执行时会话已失效；仅 Cookie 不够。 |
| 403 | `FORBIDDEN`，操作者不是当前超级管理员、已停用、代登录或没有权限；也拒绝自己和任何超级管理员目标。 |
| 404 | `USER_NOT_FOUND`，目标不存在；缺少路径 ID 时为通用 `NOT_FOUND`。 |
| 409 | `USER_NOT_ADMIN`，目标当前是普通用户，无需撤销；不更新角色、不追加审计。目标是否停用／验证不改变这个结果。 |
| 422 | `INVALID_REQUEST`，正文或路径参数不符合 schema。 |
| 500 | `INTERNAL_SERVER_ERROR`，数据库、库调用、审计或库返回结果异常，先回滚，不回显底层异常。 |

任命的 `USER_ALREADY_ADMIN`／`TARGET_USER_BANNED`／`TARGET_EMAIL_NOT_VERIFIED` 仍只用于 `{ "role": "admin" }`。权限不足先于目标查询，不向普通用户或管理员泄露目标状态。

重复撤销返回 409。在没有中间重新任命的情况下，两位超级管理员并发撤销同一管理员，只有一次角色变化及一条成功审计；另一请求读到当前 `user` 后返回 409。若已重新任命，再次撤销是新的真实变化，应新增审计。本接口按锁定后的当前角色处理，不支持请求版本号、幂等键或自动重放操作。

## 请求流程、会话与原子性

1. 复用 `/api/admin/v1` 的 Bearer 会话、`management:access` 和官方 `user:set-role` 权限。权限表不新增能力，`user:set-role` 仍仅授予 `super_admin`。
2. 将原任命服务扩展为实际共用的 `changeAdminRole`。保留 `READ COMMITTED`、5 秒锁等待限制及按用户 ID 升序锁定操作者／目标；等待之后重新读取当前角色，不使用客户端角色或此前目标快照。
3. 锁定后重新检查操作者角色、停用状态、权限及绑定事务的权威会话，拒绝代登录、失效凭据和受保护目标。任命检查普通目标的停用／验证状态；撤销只接受当前 `admin`，不改变这些状态。
4. 通过现有 `createTransactionAuth` 将 Better Auth Drizzle adapter 绑定到本次事务，调用官方 `auth.api.setRole({ body: { userId, role: 'user' }, headers })`。只传当前 Bearer 认证头，不转发客户端 Cookie，不复制库的角色更新逻辑。
5. 核对返回的目标 ID 和角色后，同事务追加 `user.admin_revoked`。角色、审计或结果异常均先回滚，退出事务后再映射库的 401／403；不在事务里吞异常提交部分写入。

不会强制退出目标的所有会话。当前项目关闭 Cookie 会话缓存，每次管理请求读取 PostgreSQL 当前角色；撤销提交后新发起的管理请求返回 403，已有凭据仍可作为普通用户获取会话及登录。已开始执行的请求不会被追溯取消；后续敏感业务写入仍须在事务内重验当前权限。停用或未验证账号原有登录限制不变。

## 审计与保护边界

沿用 `audit_event`，撤销事件固定为 `user.admin_revoked`，语义是 `admin → user`；`actor_user_id` 为当前内部操作者 ID，`target` 为目标内部 ID，`outcome` 为 `success`，ID 和时间由 PostgreSQL 生成。任命仍为 `user.admin_granted`；域名及历史审计保持不变，不记录完整用户资料或请求正文。

审计失败回滚撤销，管理员角色保持原样，修复后可重试；失败／重复请求不产生成功事件。不开放审计修改／删除。该事务审计不是不可变归档，数据库所有者仍能改表，不能称为防篡改。

## 第三方能力核对（2026-11-25）

实施前核对 `apps/api/package.json`、`bun.lock`、官方文档及已安装源码／类型：Better Auth/Admin 和 Drizzle adapter 1.7.18、Drizzle ORM 0.45.2、pg 8.23.1、Elysia 2.0.0-rc.3 及 `@elysia/openapi` 2.0.0-rc.1。沿用 Better Auth／Elysia 的 MIT 和 Drizzle 的 Apache-2.0 许可，没有新增依赖：

- 官方 `setRole` 接受已配置的 `user`，通过 `getAuthoritativeSessionFromCtx` 验证当前操作者及 `user:set-role`，调用 internal adapter 只设置角色；没有要求目标未停用／已验证，也没有自动撤销目标会话或修改其验证／停用字段。
- 库不保护超级管理员目标、不限制单角色，也不覆盖项目审计及重复撤销语义。继续使用官方 API 和事务 adapter，仅补充这些业务检查。原生 `/api/auth/admin/*` 保持关闭，不能从原生角色接口绕过本策略。
- Drizzle 已支持外层事务与有序行锁，复用既有事务认证辅助函数；真实库测试验证官方更新和审计确实在同一连接回滚。
- Elysia 2 使用原生 `t.Union` 扩展请求／成功响应的两个角色字面量，保持逐状态响应 schema，OpenAPI 在本地生成。不引入 v1 插件或维护另一套类型包。
- Node.js 24 用于开发测试，Bun 1.4.4 运行 API；React 和 Flutter 均通过相同 PATCH、JSON 和 Bearer 接入。本步仅更新契约，不修改客户端。

官方依据：[Admin／Set Role](https://www.better-auth.com/docs/plugins/admin#set-user-role) · [Admin 自定义权限](https://www.better-auth.com/docs/plugins/admin#custom-permissions) · [Drizzle adapter](https://www.better-auth.com/docs/adapters/drizzle) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [Elysia 2 校验](https://next.elysiajs.com/essential/validation/)。实际行为以锁定的 1.7.18 源码和项目级测试为准。

## 迁移与测试运行

继续复用 `0000`–`0004`、单角色字段和现有审计表，不新增 schema／迁移，不操作业务库或真实账号。业务库已应用该基线时只需重新加载 API；若尚未应用 `0003`／`0004`，由开发者核对 `DATABASE_URL` 后显式执行迁移，不再次清库。

角色的真实测试继续使用 `ADMIN_ROLE_TEST_DATABASE_URL`：它必须与 `DATABASE_URL` 完全一致，主机必须为 `127.0.0.1`，库名以 `folinel_admin_role_test_` 开头，测试启动时用户和审计表为空。在独立空库显式应用现有迁移后运行：

```bash
DATABASE_URL="$ADMIN_ROLE_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/admin-roles.integration.test.ts
```

测试只清理经过上述校验的独立库记录；初始化和域名测试继续各用另一独立库，不回退到开发库／生产库。测试不真实发信，完整验证结果见下文。

## 核心改动与使用方法

- `apps/api/src/auth/admin-roles.ts`：原任命服务改为 `changeAdminRole`，共同承担有序行锁、事务内重新授权和官方 `setRole`；按请求角色分别检查任命／撤销条件，写入各自事件，库异常仍在回滚之后映射。
- `apps/api/src/routes/admin/index.ts`：原 PATCH 的请求和成功响应扩展为 `admin`／`user`，增加 `409 USER_NOT_ADMIN`，按已提交结果返回最小 ID 和角色。OpenAPI 的 `operationId` 改为 `changeAdminRole`，路径和原任命的成功格式不变。
- `apps/api/src/auth/permissions.ts`、`config.ts` 与现有数据库 schema 不需修改：复用已有官方权限、事务 adapter、枚举和审计表。没有新增认证路由或全局会话退出规则。
- `apps/api/tests/admin-role-change.test.ts`：将原任命测试重命名为这个共用文件，现有 42 项任命行为加上 34 项撤销行为。`admin-roles.integration.test.ts` 保留原 17 项任命测试，新增 23 项撤销、会话、目标状态、并发及回滚测试。

已应用现有迁移时，在 workspace 根目录运行 `bun run dev` 或重新加载 API。使用超级管理员 Bearer 凭据，向上面的 PATCH 发送 `{ "role": "user" }`；目标必须使用已确认的内部用户 ID，不记录完整登录或会话响应。成功后，目标原凭据的新 `/api/admin/v1/me` 请求应返回 403；正常未停用、已验证账号的 `/api/auth/get-session` 仍可返回当前 `user` 角色。撤销不代表删除账号或封禁，也没有新增用户查询界面。

## 验证结果（2026-11-25）

- 先添加撤销行为测试，确认原实现将 `{ "role": "user" }` 拒绝为 422，而期望为 200；随后扩展实现。相关 96 项测试通过，Node.js 24.22.1 下完整常规测试 222 项通过，62 项真实库测试默认跳过。
- 在三套新建、仅本机可达的独立 PostgreSQL 18.7 数据库显式应用 `0000`–`0004`：任免 40 项、初始化 7 项、域名／审计 15 项全部通过。常规及独立库合计覆盖当前全部 284 项测试。
- 真实库验证旧会话失去管理权限但仍可普通登录、目标资料与停用／验证状态不变、重复／并发撤销只有一次提交、任命与撤销并发符合当前角色、重新任命后的新撤销保留完整历史，以及角色／审计失败和库更新后抛出 401／403 的真实回滚。
- Bun 1.4.4 临时 HTTP 服务验证 200／400／401／403／404／409／422／500；审计失败保留管理员及旧会话管理权限，修复后可撤销。停用且未验证的管理员可以收回角色，状态保持不变；旧凭据的管理请求转为 403，普通会话／登录仍为 200。原生角色入口仍为 404。
- workspace `typecheck`、`lint`、`build`、OpenAPI 生成和 `git diff --check` 通过。生成契约的请求／成功响应角色枚举只有 `admin`／`user`，包含 `USER_NOT_ADMIN`，没有公开原生管理路径；Drizzle 生成检查没有 schema 变化，没有新迁移或元数据。
- 复用上一步已核对的临时 PostgreSQL 18.7.0-beta.19 工具，只在 `/tmp/opencode/` 的本机集群中新建测试库，没有新增 workspace 依赖。测试及 HTTP 验证不真实发信；没有修改管理界面源码、真实环境文件或业务库。
- 核对源码及固定错误没有新增敏感日志。三套测试库已恢复为零用户／凭据／会话／验证码／审计、三条初始域名规则和五条迁移；自己启动的 HTTP 和 PostgreSQL 服务均已停止。业务库是否已应用 `0003`／`0004` 未在本步查询，仍由开发者确认。
