# 用户停用／恢复、详情与组合筛选

## 本轮授权与边界（2026-11-26）

用户明确要求直接完成剩余三组 API。本轮连续实现停用／恢复、详情／更多筛选和[会话管理](api-session-management.md)，分别验证后一起交付，不再逐项等待确认。只修改 API、测试及文档，不修改客户端、真实环境文件、业务库或收费资源；找回密码确认、账号编辑／删除、平台登录仍不在范围内。

- 普通管理员只查看／管理 `role=user` 的目标，不能查看其他管理员、超管或通过查询参数改变范围。
- 超管可只读查看三角色（保持已有列表可查自己及其他超管），停用／恢复及后台会话操作仅面向普通用户和管理员。自己及任何超管不能作为后台写操作目标；本人会话管理使用账户接口。
- 角色来自 PostgreSQL 当前记录。角色任免和域名配置仍仅超管；不会合并 Better Auth 默认管理员的全部权限。

## 第三方能力核对

实施前核对 `apps/api/package.json`、`bun.lock`、官方文档及锁定源码：Better Auth／Drizzle adapter 1.7.18、Drizzle ORM 0.45.2、pg 8.23.1、Elysia 2.0.0-rc.3、`@elysia/openapi` 2.0.0-rc.1、Zod 4.6.7。沿用 MIT／Apache-2.0 许可的现有依赖，无新增应用依赖或迁移；Bun 1.4.4 运行 API，Node.js 24.22.1 用于工具及 Vitest。

1. 官方 Admin `banUser` 更新停用字段并删除目标会话；`unbanUser` 清除停用字段。复用两者及自定义 `user:ban`，项目补目标角色限制、必填理由、锁、结果核验及同事务审计。
2. 官方允许 `banExpiresIn` 并在建会话时自动解除过期停用，不满足只手动恢复。项目不转发到期选项，新停用固定 `banExpires=null`；通过官方 `user.update.before` 拒绝非 `unbanUser` 路径清除停用，避免存量过期记录被登录自动恢复。不复制 Admin 插件或密码验证实现。
3. 停用理由仅向授权管理者的详情接口披露。使用官方插件 schema 的 `returned:false` 隐藏原生用户响应中的 `banReason`；管理详情通过受权限限制的数据库白名单投影读取。原生登录错误使用固定提示，不附理由。1.7.18 官方生成器仍在 properties 中列出 returned:false 的可选字段，项目在已有文档投影中同步隐藏公开 User 的 banReason；不更改库源码或手改生成文件。
4. 官方 `listUsers` 只有一个筛选字段及一个姓名或邮箱搜索，不能表达全部状态／时间条件 AND（姓名包含 OR 邮箱包含），也不保证目标角色范围。为保持一种查询语义，列表改用现有 Drizzle 参数化条件及五字段投影，数据库端先过滤再分页，列表和总数共享同一条件／只读快照。认证与访问控制仍由 Better Auth 处理，不先加载全量后过滤。
5. 详情只需按内部 ID 读取明确的白名单；官方 `getUser` 返回通用用户模型，项目通过 Drizzle 显式投影防止新模型字段自动扩大披露。复用已有认证及 `user:get` 权限，不建立通用查询框架、repository 或 DI 容器。
6. Elysia v2 options 在 handler 前，schema 同步生成 OpenAPI；不用 v1 `@elysiajs/*` 插件。管理 HTTP 鉴权提取为命名插件，独立路由显式依赖，前置会话实例也启用只读配置，防止进入业务快照前清理已过期会话；原生会话刷新配置不变。React／Flutter 使用同一 Bearer、JSON 和 OpenAPI，客户端接入不在本步。项目已声明的 PostgreSQL skill 在当前环境不可加载，不将其当作已完成审查。

官方依据：[Admin 与权限](https://www.better-auth.com/docs/plugins/admin) · [Database hooks／插件 schema](https://www.better-auth.com/docs/concepts/database) · [插件扩展](https://www.better-auth.com/docs/guides/your-first-plugin) · [Drizzle 条件](https://orm.drizzle.team/docs/operators) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [Elysia 2 校验](https://next.elysiajs.com/essential/validation/)。实际行为以锁定源码和项目测试为准，不把当前官网的其他版本行为当作已验证结果。

## 停用／恢复

```http
PATCH /api/admin/v1/users/<userId>/status
Authorization: Bearer <token>
Content-Type: application/json

{"banned":true,"reason":"需要停用的业务原因"}
```

恢复提交 `{"banned":false}`。理由原始长度 1–500 字符，去除首尾空白后必须非空；不解释为 HTML，不回显到错误或日志。服务只接收内部目标 ID、服务端选择的状态及理由；客户端操作者、角色、密码、到期选项不决定目标或策略。

成功 `200 { data: { id: "<userId>", banned: true|false } }`，不返回理由、密码、Cookie 或 token。停用／恢复字段、目标会话清理和 `user.banned`／`user.restored` 成功审计同事务。审计只保存操作者／事件／目标／结果，不复制理由或用户正文。

- 新停用没有到期时间，必须手动恢复。停用删除全部会话（包括过期残留），不限 100 条；不改变密码、角色、验证状态或普通资料。
- 恢复清空 `banReason`／`banExpires`，不改变密码、角色和验证状态；同时清理异常残留会话，不能因恢复而复活旧 Bearer。之后符合登录条件的账号可重新登录，未验证账号仍不能登录。
- 禁止操作自己、任何超管，以及管理员操作非普通目标；目标未验证不妨碍授权管理者停用／恢复。
- 重复停用返回 `409 USER_ALREADY_BANNED`；恢复非停用账号返回 `409 USER_NOT_BANNED`，不修改理由或重复写审计。

| 状态 | 固定错误 |
| --- | --- |
| 400 | `INVALID_JSON`，正文不是 JSON |
| 401 | `UNAUTHORIZED`，没有有效 Bearer 或事务内会话已失效 |
| 403 | `FORBIDDEN`，操作者／目标超出权限，或停用／代登录 |
| 404 | `USER_NOT_FOUND`，合法目标 ID 未命中 |
| 409 | `USER_ALREADY_BANNED`／`USER_NOT_BANNED` |
| 422 | `INVALID_REQUEST`，状态、理由或 ID 格式无效 |
| 500 | `INTERNAL_SERVER_ERROR`，保存、会话清理、审计、锁超时或提交异常 |

请求流程：HTTP 管理权限边界 → 同一顺序锁定操作者和目标 → 事务内重新验证 Bearer／当前角色／具体权限并锁定当前会话 → 保护目标及检查状态 → 官方停用／恢复 → 核验数据库字段及全部会话已清理 → 成功审计 → 确认提交后返回。公开密码登录和既有改密码／更换邮箱共用用户行锁，先完成的在途登录也会被后续停用撤销，先完成的停用会阻止后续登录。

## 详情（只读）

`GET /api/admin/v1/users/<userId>`，成功为 `{ data: { id, email, role, emailVerified, banned, name, image, createdAt, updatedAt, banReason, banExpires } }`。时间为 ISO 8601；`image`、`banReason`、`banExpires` 可为 null，空 `banned` 按 false。

普通管理员仅能读取普通用户详情；查询已存在的管理员／超管返回 403，不返回任何资料。超管保持三角色只读范围。不存在的目标 404，未登录 401，无权限 403，ID 无效 422，查询异常 500。详情不写审计，不刷新或删除会话，不开放资料编辑、账号删除、凭据、会话 token 或用户正文。

## 更多筛选

`GET /api/admin/v1/users` 保留原五个用户字段及 `{ users, total, limit, offset }`，固定 ID 升序；默认 limit=20、最多 100，offset=0–1,000,000。新参数：

| 参数 | 行为 |
| --- | --- |
| `email` | 原始长度最多 254，trim／小写后合法完整邮箱精确匹配 |
| `role` | `user`／`admin`／`super_admin`，管理员声明其它角色返回 403，不能扩大范围 |
| `emailVerified` | 只接受查询字符串 `true`／`false` |
| `banned` | 只接受 `true`／`false`；false 包括数据库 null |
| `createdFrom` | 带时区的 ISO 8601，注册时间大于等于此时间 |
| `createdTo` | 带时区的 ISO 8601，注册时间小于等于此时间 |
| `keyword` | 原始长度 1–100，trim 后非空，姓名或邮箱不区分大小写的字面包含 |

条件默认同时满足，关键词内部为姓名 OR 邮箱；`%`、`_`、反斜杠转义为字面字符，不提供通配符或任意 SQL／排序。单边时间范围有效，from>to 或非法时间返回 422。管理员范围在列表和 total 的同一 SQL 条件中强制 `role=user`，不受客户端操作者、原生 filter／search 字段影响。有效未命中返回 200 空列表；无效参数不回退全量。

例：`?role=user&emailVerified=true&banned=false&createdFrom=2026-01-01T00%3A00%3A00Z&keyword=alice`。Web 使用 URLSearchParams，Flutter 使用 Uri.queryParameters；尤其 `+`、时区和引号不可手工拼接或双重编码。

列表和 total 在同一 REPEATABLE READ／READ ONLY 快照，先过滤再分页；不保证跨请求快照，也不提前做全文索引、导出或深分页优化。失败直接脱敏 500，不伪装为空列表。所有响应 `Cache-Control: no-store`。

## 验证与运行

### 核心文件

- `apps/api/src/routes/admin/users.ts`、`user-model.ts`：列表、只读详情、状态 PATCH 的请求／响应和 OpenAPI；`admin/index.ts` 只组合模块及保留原域名／角色接口。
- `apps/api/src/auth/admin-users.ts`：Zod 参数规范化、SQL 权限范围、五／十一字段投影和同页快照；不建立通用查询器。
- `apps/api/src/auth/admin-user-status.ts`：官方停用／恢复、结果及非状态字段核验、会话清理和原子审计。
- `apps/api/src/auth/management-policy.ts`、`src/plugins/admin-access.ts`：真实复用的权限、目标范围、同序用户锁和当前会话锁；HTTP 前置会话也只读。
- `apps/api/src/auth/config.ts`、`src/app.ts`：官方手动恢复 hook、原生理由隐藏和公开 User 文档投影；不修改库或原生入口白名单。
- `apps/api/tests/user-management.test.ts`、`user-management.integration.test.ts`：新增契约／真实库行为；原用户查询测试同步改用驱动级故障注入，保留分页、精确邮箱、实际 SQL 故障和只读快照回归，不再依赖已替换的官方 listUsers 实现细节。

已有 `0000`–`0004` 无需新迁移；运行 `bun run dev` 重启 API。真实库测试仅使用明确的本机隔离库，不能回退到开发／生产。新增 `USER_MANAGEMENT_TEST_DATABASE_URL` 必须等于 DATABASE_URL，主机 127.0.0.1、库名 `folinel_user_management_test_*`；既有用户列表测试继续使用自己的 ADMIN_USER_TEST_DATABASE_URL。测试 SMTP 使用替身，不真实发信。

在独立空库显式应用既有迁移并设置隔离变量后，运行：

```bash
DATABASE_URL="$USER_MANAGEMENT_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/user-management.integration.test.ts
```

### 实际结果（2026-11-26）

- 先添加停用／详情测试，两项按预期因路径 404 失败；本人三角色会话先行测试也因 404 失败，再实现对应接口。
- 本轮新增真实库 **87 项通过**：停用／恢复 30、详情／组合筛选 23、本人／后台会话及交叉并发 34。覆盖目标矩阵、必填理由、只手动恢复、存量过期停用、凭据／角色／验证不变、复活防护、无 token、全部筛选 AND、姓名 OR 邮箱、字面特殊字符和时间／时区边界。
- 保存 hook 拒绝和实际 SQL、会话漏删／SQL、审计约束及 COMMIT 延迟约束均验证回滚；注入阶段有到达断言，不把提前拒绝当作保存阶段失败。NOWAIT 证明实际用户锁持有，验证并发停用一次成功、先／后登录不会遗留遗漏会话。
- 补充只读前置鉴权测试先复现删除初始过期会话；改用命名插件的只读会话实例后通过。公开 User schema 先复现官方生成器残留私有理由字段，文档投影同步后通过，不改变原生刷新配置。
- 本轮相关分页／契约单测与 OpenAPI 共 **147 项通过**；完整常规测试 **573 项通过**（其中 12 项 OpenAPI），真实库默认跳过并分别显式运行，十组共 **410 项通过**：

  | 隔离库行为 | 测试数 |
  | --- | ---: |
  | 本轮停用／恢复、详情／筛选及会话管理 | 87 |
  | 已登录改密码 | 43 |
  | 找回密码申请 | 40 |
  | 注册密码归属 | 55 |
  | 首个超管初始化 | 7 |
  | 域名配置 | 15 |
  | 管理员任免 | 40 |
  | 既有分页／邮箱精确查询回归 | 35 |
  | 更换邮箱申请 | 47 |
  | 更换邮箱确认 | 41 |

  当前合计 **983 项通过**。各隔离变量与 DATABASE_URL 完全相同、其他变量显式清空；至多两组真实库并行，没有放宽断言或测试超时。
- 独立 Bun HTTP 验证详情、组合筛选、本人单条／其它撤销、停用阻止登录、手动恢复后新登录和后台清空；原 Bearer 不轮换，旧会话不复活，不使用真实 SMTP。
- workspace typecheck、lint、build、OpenAPI 生成与源码逐项核对通过；Drizzle 官方生成检查无 schema／迁移差异，迁移及元数据指纹未变。Bun 1.4.4／Node.js 24.22.1，无新增依赖、客户端源码变更、业务库操作、真实邮件或收费资源。

- 十套自建隔离库已核对并恢复零用户、凭据、会话、验证码和审计，保留三条初始域名及五条既有迁移；故障约束与测试库活动连接均为 0。测试 HTTP 子进程已退出，自建 PostgreSQL 已停止。
- 日志核对未出现密码字面值、密码／OTP 哈希、认证头或失败语句／行详情，`git diff --check` 通过。未清理真实环境文件或丢弃既有用户工作，全部变更未提交／推送。

本轮四类账号管理 API 完成后曾停止，不等于整个账号系统已完成；用户随后另行授权补齐[找回密码确认](api-password-reset-confirm.md)，平台接入仍待独立授权。

明确失败的事务回滚，但 COMMIT 确认断线仍可能结果不确定。撤销或停用不追溯取消已经执行的业务请求。普通审计不等于防篡改归档，不开放业务审计修改／删除。
