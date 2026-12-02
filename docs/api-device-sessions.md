# 本人设备列表与按设备退出

## 当前步骤（2026-11-27）

用户已授权实现本人设备列表／按设备退出，两个接口已完成并验证；21 项路由契约、54 项本步隔离库及 1389 项完整回归通过，收尾已完成。沿用[登录设备绑定／限额](api-device-management.md)，不修改 Flutter／React，不增加后台设备权限，不新增登录入口或会员权益。

## 第三方能力核对

沿用 Better Auth／Drizzle adapter 1.7.18（MIT）、Elysia 2.0.0-rc.3／@elysia/openapi 2.0.0-rc.1（MIT）、Drizzle ORM 0.45.2（Apache-2.0）、pg 8.23.1／Zod 4.6.7（MIT）。2026-11-27 已核对现有依赖、官方会话／事务／OpenAPI 文档及锁定发布源码；不新增或升级应用依赖。本步已通过 Node.js 24 类型／路由测试、明确隔离 PostgreSQL 和独立 Bun HTTP 接入验证，最终回归结果见文末。

- Better Auth 原生 `listSessions` 要求 fresh session，按会话而非安装关联返回，adapter 默认枚举上限也不能当作完整设备列表；不调用它再手工去重。复用官方 Bearer 解析及项目有效会话资格，直接投影既有设备／有效会话关联，不读取目标 token 或哈希。
- 官方 `revokeSession` 接受 token，`revokeOtherSessions` 先枚举会话，`revokeSessions` 删除整个账号；都不直接提供同用户＋设备 ID 的完整撤销。复用现有事务认证实例的官方 `adapter.deleteMany`，以服务端当前 user ID 和已验证设备 ID 作 AND 条件，核对实际删除行数和无残留，不自制会话／密码算法。
- 锁定 Drizzle adapter 的 `deleteMany` 使用同一数据库连接和条件 DELETE，返回真实受影响行数；session 附加字段 `deviceId` 已由官方 schema 扩展登记。没有 Cookie cache、secondary storage、Redis 或保留撤销会话策略；以后引入时须重新验证即时退出及事务边界。
- 官方 Multi Session 的设备列表实际管理同一浏览器内的多账号 Cookie，Device Authorization 是 RFC 8628 授权流程；不能替代本账号跨安装管理。沿用上一设备步骤的候选插件核对，不安装不适用插件或指纹库。
- 列表采用 Drizzle repeatable-read／read-only 快照，关闭官方会话刷新及过期清理；退出采用既有用户锁、当前／目标会话锁和 read-committed 事务，与登录、改密码、更换邮箱及停用同序。Elysia 使用明确 schema、项目错误和离线生成的 OpenAPI；网页／React 和 Flutter 都只使用原 Bearer 与公开 UUID，不用目标 token。

官方依据：[会话管理](https://www.better-auth.com/docs/concepts/session-management) · [数据库及 adapter](https://www.better-auth.com/docs/concepts/database) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [Elysia 2 OpenAPI](https://next.elysiajs.com/patterns/openapi.md)。发布源码核对 `better-auth/dist/api/routes/session.mjs` 与 `@better-auth/drizzle-adapter/dist/index.mjs`，以锁定版本和项目测试为准。

## 接口和资格

| 方法／路径 | 行为 |
| --- | --- |
| `GET /api/v1/account/devices` | 当前账号全部占用登录名额的有效设备，每个设备一条，无分页或 100 条默认上限。 |
| `DELETE /api/v1/account/devices/:deviceId` | 撤销自己一个有效设备的全部会话，包括同设备的过期／异常残留；可以退出当前设备。无正文。 |

三角色都只管理自己，只要求有效、已绑定的 Bearer；禁止停用或代登录，不额外要求近期登录、密码、OTP 或设备秘密。客户端 user ID、角色、Cookie、设备 token、会话 token 和查询／正文选项不决定主体或撤销范围。无后台设备列表／退出、设备改名／删除记录或批量退出接口。

### 列表

```json
{
  "data": {
    "devices": [{
      "id": "<deviceUuid>",
      "createdAt": "2026-11-27T00:00:00.000Z",
      "lastLoggedInAt": "2026-11-27T00:00:00.000Z",
      "isCurrent": true
    }]
  }
}
```

固定四字段，按最近成功登录时间降序、设备 ID 升序。只列至少一个未过期、非代登录会话的本人设备；无会话、仅过期／代登录残留、未绑定旧会话和他人设备不列出。同设备多条会话仍只算一条，`isCurrent` 由服务端当前会话的设备关联决定。

不返回账号资料、会话 ID／token、设备秘密／哈希、IP／User-Agent、名称或平台；时间不表示即时在线／最近活跃，UUID 不代表物理硬件。列表业务不刷新／删除／更新设备、会员或会话、不写审计。既有前置设备认证仍可先处理 Pro 到期缩减或未绑定旧会话，这与列表的只读快照分开。

### 按设备退出

成功 `200 { "data": { "revokedCount": <actualSessionRows> } }`，计数含该设备的过期／异常会话残留。目标必须属于当前账号且仍有有效非代登录会话；未知、他人或没有有效会话的设备统一 `404 DEVICE_NOT_FOUND`，失败不清理残留、不写成功审计。格式无效的 UUID 为 422，支持标准 UUID 大小写，不接受秘密或 token 替代。

退出保留 `login_device` 全部字段和凭据，不修改账号、密码、角色、会员、点数、其他设备或原当前会话；退出当前设备是唯一允许删除原当前会话的情况，成功后旧 Bearer 的下一请求为 401，原生会话查询为空。不返回新 Cookie、Bearer 或设备秘密。

设备会话删除、完整性核验和 `session.device_revoked` 成功审计同一 PostgreSQL 事务；审计 actor 为当前 user ID、target 为设备 UUID，不记录密码、token、秘密／哈希、IP／User-Agent。两次并发退出同一个其他设备只有一次成功，另一为统一 404；等待用户锁后重新验证当前 Bearer，不能用已被重登／改密码／停用撤销的在途会话继续操作。

退出不是停用／永久设备封禁。先完成的同设备登录会被后续退出一起撤销；先完成退出后，正确密码的新登录仍允许并受现有名额规则限制。释放免费名额，不复活旧会话，不自动踢其他设备。不能撤回已经通过认证并执行中的原业务请求；COMMIT 确认或传输断线仍可能结果不确定，重查列表可确认，重试时已经退出的设备为 404。

## 失败与验证边界

- 无有效／绑定会话为 401，停用／代登录资格为 403（已先撤销会话时为 401）；无目标为 404，参数无效为 422，未知库／SQL／核验／审计／COMMIT 异常为项目脱敏 500。
- 所有响应 `Cache-Control: no-store`，不回显底层异常或发布凭据；秘密和 SQL 参数不得进入日志。
- 先写契约与真实隔离库行为测试，再实现；验证涵盖三角色本人权限、四字段白名单、同设备去重／完整列表、只读快照、过期／他人／旧会话、当前设备退出、免费名额释放、设备记录保留、并发登录／退出、实际删除数量、SQL／审计／COMMIT 回滚、原生不可绕过及独立 Bun HTTP。
- 真实测试只用显式 `DEVICE_MANAGEMENT_TEST_DATABASE_URL` 指向本机 `folinel_device_management_test_` 隔离空库，必须与 `DATABASE_URL` 完全一致；不回退业务库，不发送真实 SMTP。已有 `0007`／`0008` 必须由开发者显式迁移，本步不新增迁移、不操作业务库。

## 核心文件与请求流程

| 文件 | 职责 |
| --- | --- |
| `apps/api/src/auth/device-management.ts` | 本人列表的只读快照、退出的用户锁／重新鉴权／当前与目标会话锁、官方条件删除、保留性核验及原子成功审计。服务只收明确 Bearer／UUID 参数。 |
| `apps/api/src/auth/login-devices.ts` | 导出实际复用的 `readActiveLoginDevices`，列表与既有登录额度共享同一有效安装定义；查询只投影公开 ID 和时间，不读取 token／秘密／哈希。 |
| `apps/api/src/routes/account/devices.ts`／`index.ts` | 两个本人 HTTP 入口、固定四字段、UUID schema、逐状态错误与 OpenAPI，并在 account 父路由组合；不新增后台入口。 |
| `apps/api/src/auth/management-policy.ts`／`config.ts` | 复用既有官方 Bearer、资格、同序用户／当前会话锁、事务 adapter 和脱敏边界；本步不重写这些认证机制。 |
| `apps/api/tests/device-management.test.ts`／`device-management.integration.test.ts` | 路由白名单／错误契约，以及真实隔离数据库的权限、完整性、并发、失败恢复和独立 HTTP 行为。 |
| `apps/api/tests/fixtures/device-server.ts` | 共用现有本机 Bun 测试服务器，显式校验两种独立设备测试库，不接受业务库；只输出端口，完成后关闭 HTTP／连接池并退出。 |

```text
GET /api/v1/account/devices + 原 Bearer
  → 既有前置设备认证（必要的到期／旧会话撤销独立提交）
  → 官方有效账号／绑定会话与设备列表共用只读快照
  → 按不同有效安装投影四字段，当前标记由会话关联决定
  → 提交只读事务，返回 { data: { devices } }

DELETE /api/v1/account/devices/:deviceId + 原 Bearer
  → 既有前置设备认证 + UUID 校验
  → 官方解析本人 → 用户锁 → 从数据库重新鉴权并锁当前会话
  → 同用户设备 UUID + 目标全部会话锁，证明目标仍有效
  → 官方 adapter.deleteMany(userId AND deviceId)
  → 核对行数／无残留、设备登记及非目标当前会话未变
  → 写 session.device_revoked，最后复核当前授权期限
  → COMMIT 成功后返回 { data: { revokedCount } }
```

## 运行与真实接入边界

本步没有新表、字段、依赖或迁移，复用已有 `0007`／`0008`；业务库尚未应用时仍需开发者确认目标和备份后显式迁移，启动 API 不会迁移。本步只在专用隔离空库应用既有迁移。开发重启用 `bun run dev`。

先显式配置并迁移 `DEVICE_MANAGEMENT_TEST_DATABASE_URL` 指向的隔离空库，再在 workspace 根目录运行：

```bash
DATABASE_URL="$DEVICE_MANAGEMENT_TEST_DATABASE_URL" DATABASE_SSL=false \
  BETTER_AUTH_SECRET=isolated-device-test-secret-at-least-32-characters \
  BETTER_AUTH_URL=http://127.0.0.1:8787 SMTP_FROM=invalid@example.test \
  bun --no-env-file run --cwd apps/api test tests/device-management.integration.test.ts
```

21 项路由契约可用 `bun run --cwd apps/api test tests/device-management.test.ts`。常规运行缺少隔离库变量时会跳过真实库组，不能把跳过项算作通过。客户端仍需安排登录设备头保存和这两个接口的实际接入；本步不发真实邮件、不部署，不把本机／替身测试当作安全存储、网络或上线验收。

## 验证结果（2026-11-27）

- 先行三项路由契约及两项真实数据库行为测试先以 404 失败，再因新增接口转为通过。
- 21 项路由契约与 54 项本步隔离库测试全部通过：三角色只读本人列表／退出、四字段和归属白名单、110 个不同设备、111 条同设备会话及过期／异常残留、免费名额释放、当前设备退出、登记保留及重登、到期／旧会话过渡、双向在途登录／退出、锁后资格复核、漏删／谎报计数、SQL／审计／真实 COMMIT 回滚、日志安全和独立 Bun HTTP。
- 原有效绑定会话的邮箱验证状态保持；另一个账号 Cookie／伪造查询不能覆盖当前 Bearer，列表真实 SQL 失败也脱敏且不改数据。当前会话在途过期时列表／退出均拒绝迟到成功。
- 735 项常规测试通过，654 项真实库测试在常规运行中跳过后，分别在十四个明确隔离库中全部通过；合计 1389 项，无失败。21／54 本步测试与上一登录绑定的 43 项都包含在完整总数内，不重复计数。
- workspace typecheck、lint、build、OpenAPI 生成／全文源码与产物一致性和 Drizzle 无进一步 schema 差异检查通过；数据库 schema、所有原迁移／元数据、既有认证配置／权限边界、依赖和客户端基线未改动，没有新迁移。
- 十四个行为库及原迁移保留库的测试数据、临时对象／角色、连接已清理，独立 HTTP 子进程已关闭，本次 PostgreSQL 已停止；域名种子和迁移保留。没有基线文件删除，不操作业务库、不部署、不真实发信、不创建收费资源；既有未提交工作保留，本步尚未提交。

本步交付后停止。剩余是客户端设备头／列表／退出接入、安全保存和真实环境验收；后台设备管理、设备改名／删除、批量退出、硬件认证及其他会员权益均不属于本步授权。
