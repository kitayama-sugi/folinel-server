# 本人及后台会话列表／主动撤销

## 目标与第三方核对（2026-11-26）

用户要求与停用／恢复、详情／筛选一并完成。沿用[本轮依赖与权限核对](api-user-management.md#第三方能力核对)，不新增依赖、迁移或客户端代码。

2026-11-27 后续设备模块已增加登录绑定和数量限制：列表／撤销接口与原六字段不变，前置认证可能处理未绑定旧会话或 Pro 到期超额会话；这不等于列表业务主动清理目标或增加后台设备权限。2026-12-03 调整后三角色免费 2 台、有效 Pro 不限；见[设备契约与迁移](api-device-management.md)。下方 2026-11-26 结果是历史步骤，不替代当前设备回归。

后续[本人设备列表／按设备退出](api-device-sessions.md)按安装 UUID 去重／完整撤销，同设备多会话仍是一台，退出保留登记记录；这是额外的两个本人入口，不改本页六个会话接口或后台目标权限。

- Better Auth 1.7.18 管理会话和 Bearer；官方本人 `listSessions` 使用 freshSessionMiddleware，不符合“有效会话即可”，默认 adapter 枚举又最多 100 条，不能用其返回结果宣称列表完整。
- 官方单条撤销使用 token；后台单条撤销也不核验目标用户。项目先在服务端按 session ID＋user ID＋有效期锁定，再仅在事务内把 token 交给官方 `revokeSession`／`revokeUserSession`，不返回或接受客户端目标 token。
- 后台清空复用官方 `revokeUserSessions`，保留其它复用 adapter 条件 deleteMany，避开官方 revokeOtherSessions 的枚举上限。清理后检查实际删除／剩余记录，失败与成功审计同事务回滚。
- 列表用已有 Drizzle 直接投影有效 session，避免读取 token 和 100 条默认上限；认证、会话生成／验证和单条撤销不手写。只读实例关闭刷新、Cookie cache 和过期清理；不全局取消密码／邮箱等其它功能的安全要求。

官方依据：[Session management](https://www.better-auth.com/docs/concepts/session-management) · [Admin 会话权限](https://www.better-auth.com/docs/plugins/admin) · [Drizzle 条件及事务](https://orm.drizzle.team/docs/transactions)。源码核对 `api/routes/session.mjs`、`plugins/admin/routes.mjs`、`db/internal-adapter.mjs` 及 Drizzle adapter；以锁定版本及项目测试为准。

## 本人接口

| 方法／路径 | 行为 |
| --- | --- |
| `GET /api/v1/account/sessions` | 当前账号的全部有效会话 |
| `DELETE /api/v1/account/sessions/<sessionId>` | 撤销自己的一条有效会话，也可以撤销当前会话 |
| `POST /api/v1/account/sessions/revoke-others` | 撤销自己除当前会话外的所有会话，无正文 |

三角色有效 Bearer 即可，禁止停用或代登录，不要求近期登录、再次输入密码或邮件验证码。客户端 userId／角色／token 不决定目标。外部、不存在或已过期 session ID 统一 404，避免披露归属；当前会话删除成功后后续请求 401。批量保留原当前会话 ID／Bearer，不返回新 Cookie 或 token。

## 后台接口

| 方法／路径 | 行为 |
| --- | --- |
| `GET /api/admin/v1/users/<userId>/sessions` | 获准目标的全部有效会话 |
| `DELETE /api/admin/v1/users/<userId>/sessions/<sessionId>` | 撤销目标的一条有效会话 |
| `DELETE /api/admin/v1/users/<userId>/sessions` | 清空目标全部会话，无正文 |

管理员仅普通目标，超管仅普通用户和管理员；不能通过后台接口处理自己或任何超管的会话，本人使用账户接口。具体 `session:list`／`session:revoke` 权限和当前角色在服务事务内重查。停用目标没有可用会话，列表为空；清空仍可清理异常残留。目标不存在 404，目标越权 403；单条 ID 必须属于路径目标，跨用户统一 404。

## 响应与失败

列表成功：

```json
{
  "data": {
    "sessions": [{
      "id": "<sessionId>",
      "createdAt": "2026-11-26T00:00:00.000Z",
      "expiresAt": "2026-12-03T00:00:00.000Z",
      "isCurrent": true,
      "ipAddress": null,
      "userAgent": null
    }]
  }
}
```

固定六字段，不返回 token、用户资料或代登录主体。列表业务只列 expiresAt>当前时间的记录，按 createdAt 降序、ID 升序；完整查询不限制为 100 条。后台目标不等于操作者，isCurrent 为 false。IP／User-Agent 只是可伪造的创建线索，不代表可靠设备、当前位置或在线状态；数量限制另按受保护的安装关联执行，不直接用本列表行数。

撤销成功 `200 { data: { revokedCount: 1 } }`；批量返回实际删除的行数，包括过期残留。无其它会话或目标已清空为 200、revokedCount=0，不重复写成功审计。单条不存在／过期／归属不符为 `404 SESSION_NOT_FOUND`；后台目标不存在为 `404 USER_NOT_FOUND`。无有效会话 401、资格／权限无效 403、ID 格式无效 422、库／SQL／删除核验／审计／提交异常为脱敏 500。所有响应不缓存，不回显异常或 token。

撤销和 `session.revoked`／`session.others_revoked`／`session.all_revoked` 成功审计同一 PostgreSQL 事务，单条审计 target 为 session ID，批量为 user ID；不记录 token、IP 或 User-Agent。先锁用户（双用户按 ID 同序）并重新鉴权，再锁当前及目标会话；与公开登录、改密码、邮箱和停用共用用户锁。先开始的在途登录会被后续批量清理，新登录在撤销后仍允许；会话清理不等于改密码或停用。

## 验证与边界

### 核心文件与运行

- `apps/api/src/auth/session-management.ts`：六个明确的本人／后台动作，共享只读列表和同用户锁的撤销事务；单条 ID 解析后调用官方撤销，后台批量复用官方 API，其它批量复用 adapter 条件删除。
- `apps/api/src/routes/account/sessions.ts`、`routes/admin/sessions.ts`、`routes/session-model.ts`：仅开放已确认方法，固定六字段列表、计数响应及逐状态 schema；各自由 account／admin index 组合。
- `apps/api/src/auth/management-policy.ts`、`plugins/admin-access.ts`：有效会话、具体权限、管理目标及锁；不使用客户端角色／目标 token。
- `apps/api/tests/fixtures/user-management-server.ts`：明确隔离库才启动的本机 Bun HTTP 服务，只输出端口，完成后关闭 HTTP／连接池并退出。

与用户管理共用 `USER_MANAGEMENT_TEST_DATABASE_URL`，按[隔离库运行说明](api-user-management.md#验证与运行)显式执行；没有新迁移，开发运行用 `bun run dev` 重启 API。

### 实际结果（2026-11-26）

本轮 87 项新增隔离库测试全部通过，其中会话及交叉并发 **34 项**。验证三角色旧有效会话、未验证存量有效会话、停用／代登录拒绝、过期记录不清理、跨用户／token 不能替代 ID、后台目标限制及权限重查；单条可撤销当前，批量保持原会话所有字段／Bearer。

超过 100 条的完整列表和本人／后台批量已实测；实际删除计数含过期残留，零条不重复审计。单条／批量漏删、实际 SQL、三种撤销审计约束及 COMMIT 失败均恢复原会话；两次并发单条仅一次成功，另一为 404。独立 Bun HTTP 完成整个管理链路，全部原生绕过入口保持 404，没有真实发信。

当前完整 **573 项常规＋410 项隔离库＝983 项通过**；typecheck、lint、build、OpenAPI 与源码一致性及 Drizzle 无差异检查通过。完整计数、运行环境及收尾记录见[本轮验证](api-user-management.md#实际结果2026-11-26)。本轮只改 API／测试／文档，客户端接入与实际网络验证尚未完成。

原生入口仍只密码登录、get-session 和 sign-out；不开放原生列表／撤销、代登录或后台密码代设。没有 Redis／Cookie cache／secondary storage；以后引入这些必须重新验证即时撤销与事务边界。撤销不取消已在执行的业务请求，COMMIT 确认断线仍可能结果不确定。本轮只实现 API，不将本机测试当作真实客户端／网络或上线验收。
