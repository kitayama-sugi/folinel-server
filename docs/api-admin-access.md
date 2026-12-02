# 管理接口鉴权

`GET /api/admin/v1/me` 返回当前管理账号的 `{ data: { id, role } }`，供管理后台在调用管理功能前确认身份。客户端用 `Authorization: Bearer <token>` 发送认证响应头 `set-auth-token` 中的凭据。

| HTTP 状态 | 响应 |
| --- | --- |
| 200 | `data.id` 为当前用户 ID，`data.role` 为 `admin` 或 `super_admin`。 |
| 401 | `UNAUTHORIZED`，缺少有效的 Bearer 会话。 |
| 403 | `FORBIDDEN`，账号缺少管理权限、已被停用，或会话来自代登录。 |

PostgreSQL 的 `user.role` 只接受 `user`、`admin`、`super_admin` 中的一个值。迁移将已有账号设为 `user`，新账号也默认使用 `user`。管理路由在 `/api/admin/v1` 的路由模块内统一检查凭据。每次请求由 Better Auth 从 PostgreSQL 查询会话和用户，使用当前角色检查 `management:access`。`admin`、`super_admin` 均可访问自身管理会话；查询[禁用邮箱域名](api-registration-domains.md#管理端只读查询)还需独立的 `blockedEmailDomain:list` 权限，[新增规则](api-registration-domains.md#管理端新增禁用规则)需要 `blockedEmailDomain:create`，[逐条删除](api-registration-domains.md#管理端删除禁用规则)需要 `blockedEmailDomain:delete`，三者当前仅授予 `super_admin`。新增和删除事务锁定操作者用户记录后再次核对角色、停用状态和具体动作权限。授权按服务端角色和权限表判断，不能使用客户端声明的角色或操作者 ID。

管理员[任命](api-admin-appointment.md)与[撤销](api-admin-revocation.md)共用 PATCH 角色接口，另外检查官方 `user:set-role` 权限，仅授予 `super_admin`。事务内锁定操作者和目标后重新检查当前身份、权限及目标资格；只允许 `user → admin` 或 `admin → user`，拒绝自己及超级管理员目标。新管理员没有该权限，不能任免他人。撤销可处理停用或未验证的管理员，但不改变这些状态；提交后新发起的管理请求读取当前 `user` 角色并返回 403，已有普通会话不强制退出。首个超级管理员继续通过[受控交互命令](admin-bootstrap.md)初始化，原生认证白名单继续排除 `/api/auth/admin/*`，权限不意味着开放原生管理路由。

`GET /api/admin/v1/users` 另外检查官方 `user:list`，管理员仅普通目标，超管可只读查三角色；本页与 total 的同一 SQL 条件同时约束权限范围和组合筛选。详情使用 `user:get`，停用／恢复使用 `user:ban`，会话使用 `session:list`／`session:revoke`，均在服务事务内重查当前主体、角色、停用／代登录及具体权限。只读列表／详情可由超管查看自己及其他超管；后台写操作和会话管理保护自己及任何超管，本人使用账户接口。原生通用管理入口仍全部关闭。 [用户管理](api-user-management.md) · [会话管理](api-session-management.md)

HTTP 权限边界已提取为 `src/plugins/admin-access.ts` 命名插件，各独立路由显式依赖；前置会话实例也启用只读配置，不在业务快照之前清理过期会话。原生会话刷新配置不变，不把管理访问等同于任免、域名或任意目标权限。

2026-11-24 核对仓库现有 Better Auth Admin 1.7.18、Elysia 2.0.0-rc.3、Drizzle ORM 0.45.2 和 Drizzle Kit 0.31.10。Better Auth 支持多角色字符串和自定义权限，项目通过 PostgreSQL 枚举落实单角色约束。Elysia 的局部生命周期钩子覆盖管理模块及其子路由。React 和 Flutter 可直接调用应用的 HTTP 契约。 [Better Auth Admin](https://www.better-auth.com/docs/plugins/admin) · [Drizzle adapter](https://www.better-auth.com/docs/adapters/drizzle) · [Elysia 插件作用域](https://next.elysiajs.com/essential/plugin/#local-scope)
