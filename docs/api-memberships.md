# Pro／Pro+ 会员（2026-12-09）

新增 Pro+（`pro_plus`）包含 Pro 的设备不限与客户端自定义 AI 权益，并提供官方 AI 月度点数；旧 Max／Lifetime 不启用。本人和后台会员查询固定返回 `pro`、`pro_plus` 两项各自期限，按当前有效最高项展示 Free／Pro／Pro+。两方案分别续期，Pro+ 不改写 Pro 原期限；Pro+ 到期后仍有有效 Pro 即回到 Pro，否则 Free 两台。

原兑换码创建／筛选／本人核销支持 `pro`、`pro_plus`，均按 1–3650 个固定24小时天数续期，权限、限流、同码重试和同事务审计不变。Pro+ 首次／过期重开建立月度锚点，提前续费不改锚点。月度额度与字数单价需显式配置；实际 AI 生成仍待下一步。

新增 `0009_broad_night_thrasher` 迁移，已有库须停服显式升级。月度刷新、计费和额度 API 见 [Pro+ 与每月 AI 点数](api-ai-points.md)。下文仅 Free／Pro 的规则为历史记录，被本节取代。

---

# Free／Pro 会员（2026-12-03）

当前仅提供 Free 与按期限生效的 Pro。没有有效 Pro（含到期瞬间）即为 Free，最多两台有效登录设备；有效 Pro 不限。到期认证时按最近成功登录时间降序、设备 ID 升序保留两台。角色不增加设备额度。

沿用本人及后台 `GET .../memberships` 路径，返回 `{ data: { userId, memberships: [{ plan: "pro", active, expiresAt }] } }`，数组固定一项。未开通 `expiresAt: null`；到期保留日期且 `active: false`。不再返回赠点。后台仍按已有角色规则只读会员。

超管只能创建 `{ plan: "pro", durationDays: 1..3650, count?: 1..100, expiresAt?: string | null }` 兑换码；查询的可选 plan 仅接受 pro，元数据不含 giftPoints。Max／Lifetime 创建及筛选返回 422。本人以 `{ code }` 核销，按 `max(核销时刻, Pro原到期时间) + durationDays * 24小时` 续期；同码本人重试不重复加时，其他人使用返回 409。码、会员与审计仍在同一事务提交。权限、限流、随机码及秘密保护沿用既有实现。

此步不改 SQLite 存储结构、不删除数据、不新增迁移。历史 Max／Lifetime 行和赠点表只保留存储，不参与当前会员展示、兑换码列表或设备授权；旧码不可核销，详情／停用视为不存在。开发演示库只生成 Free／Pro 数据。已有业务库仍需按运行文档显式升级之前的内容库迁移。

第三方能力核对（2026-12-03）：复用现有 Elysia 2.0.0-rc.3 的字面量校验、Zod 4.6.7 服务层严格校验、Drizzle 0.45.2 的条件查询和现有事务队列；沿用 Better Auth 1.7.18、React Query 5.108.4。核对官方 Elysia validation、Drizzle conditions 源码、TanStack Query invalidation 文档。无新增依赖或自制认证。接口生成文件以 `bun run api:generate` 为准。

验证：38 个 API 测试文件／1230 项通过，7 组真实浏览器流程通过；覆盖旧方案创建及筛选 422、旧码详情／停用 404、旧码核销 409、不授予设备额度、Pro 连续续期／到期后续期／同码幂等、权限／并发／事务故障回滚。类型检查、lint、构建、OpenAPI 生成和差异检查通过。开发演示见 `docs/admin-web.md`。

下面记录之前三方案实现的历史决策，凡与本节冲突均以本节为准。

---

# 会员、兑换码与一次性赠点

## 已确认的范围（2026-11-26）

用户已一次确认本轮连续完成整个会员／兑换码核心 API，不再每个小步骤停等。只实现服务端、迁移、契约和测试，不修改界面，不接支付，不实现实际设备数量限制、WebDAV／S3 同步或 AI 调用／扣点。

设备模块于 2026-12-03 调整为[免费 2 台](api-device-management.md)、有效 Pro／Lifetime 不限的登录绑定／限额；Max 暂不纳入设备权益，但本页会员核心 API、原三方案及历史数据保留。会员查询／核销业务仍只读或原事务；其前置认证可能处理会员到期及未绑定旧会话，不把设备组合规则推广成其他权益。

- Pro、Max、Lifetime 是三套独立方案，不按等级大小自动授权。Pro／Max 具体权益尚未确定，不写死额度或创建空的权益配置框架。
- Pro／Max 各自保存有效期，可同时持有；同类续期从 max(核销时间, 原到期时间) 叠加固定天数，一天恰好 24 小时，不折算等级。到期只改变查询计算的 active，不更新／删除记录。
- Lifetime 没有到期时间，可与 Pro／Max 共存，指定的永久权益不被限时会员覆盖；已确认的方向是设备不限、WebDAV／S3 同步，但本轮不宣称对应功能已经落地。
- 买断码首次核销赠送一次性 AI 点数，数量由超管创建买断码时填写，赠点不过期。已拥有买断时不能消费另一张买断码重复赠点；同一张码的本人重试幂等，不重复加时长、赠点或成功审计。
- 角色与会员独立；三角色凭有效、已验证、未停用且非代登录的本人 Bearer 核销，无近期登录或再输密码要求。停用期间不冻结／顺延会员日期，恢复不复活旧会话或改变会员／赠点。
- 超管生成／查询／停用码，管理员仅查看普通用户会员；超管可只读看三角色会员。不开放人工改会员、赠点、扣点、删除／恢复已用码或审计修改／删除。

## 依赖核对与实际缺口

核对现有锁定版本与许可证：Better Auth／Drizzle adapter 1.7.18（MIT）、Elysia 2.0.0-rc.3 和 @elysia/openapi 2.0.0-rc.1（MIT）、Drizzle ORM 0.45.2（Apache-2.0）、pg 8.23.1 和 Zod 4.6.7（MIT）、rate-limiter-flexible 11.5.0（ISC）。Bun 1.4.4 运行服务，Node.js 24.22.1 运行工具，不升级或新增应用依赖。

- 复用 Better Auth Bearer、只读会话配置、Admin 自定义访问控制及现有用户／会话锁；原生入口仍仅登录／会话查询／退出。会员不写入原生 User，不让客户端角色或用户 ID 决定目标。
- 官方 Stripe 插件用于支付订阅，要求 Stripe，且一个 reference 同时只支持一份有效订阅，不能覆盖本轮无支付的独立 Pro／Max／Lifetime 并存、单码全局一次核销与一次赠点规则，因此不安装。
- 查阅 Voucherify 的 voucher-code-generator 源码，其随机生成依赖 Math.random，不适合作为可授权会员的秘密凭据；检索的优惠券／礼品卡框架还引入支付、POS 或其它数据库及订单语义，不能直接承担本项目同一 PostgreSQL 事务。只需要随机字节与哈希，优先使用成熟标准库 node:crypto.randomBytes／createHash／randomUUID，不复制随机／加密算法，不使用 Math.random 或自制校验和。
- 兑换码使用 128 位加密随机数，显示为 MEM- 加四组八位十六进制数。输入允许首尾空白／小写，规范化后只保存 SHA-256 哈希与末四位；哈希用于随机秘密的查找，不用于密码。完整码只在创建成功提交后返回，后续列表／详情无原文或哈希，不放入 URL、日志、审计或环境文件。
- Drizzle／PostgreSQL 负责参数化查询、事务、行锁、唯一／外键／CHECK 约束。复用现有成功审计表；会员、核销记录与赠点同事务，不用临时 verification 表（其过期清理不适合持久兑换凭据）。没有通用支付／积分钱包框架。
- 新表启用 RLS，无客户端策略；生成后另用官方 custom migration 补 PUBLIC 和已存在 anon／authenticated／service_role 的表权限撤销，不创建数据库角色。普通 PostgreSQL 同样支持。

依据：[Better Auth Stripe](https://www.better-auth.com/docs/plugins/stripe) · [Admin 访问控制](https://www.better-auth.com/docs/plugins/admin#access-control) · [Node.js 24 crypto](https://nodejs.org/docs/latest-v24.x/api/crypto.html) · [Bun 兼容性](https://bun.sh/docs/runtime/nodejs-compat) · [voucher-code-generator 源码](https://github.com/voucherifyio/voucher-code-generator-js/blob/master/voucher_codes.js) · [Drizzle 约束](https://orm.drizzle.team/docs/indexes-constraints) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [PostgreSQL 行锁](https://www.postgresql.org/docs/18/explicit-locking.html#LOCKING-ROWS)。以锁定类型、源码和 Node／独立 Bun HTTP 行为测试为准，不混用 Elysia v1 插件。React 可通过 Eden／JSON 接口，Flutter 按 OpenAPI 接入。

## 请求与响应

所有入口 Cache-Control: no-store，成功 { data: ... }，错误 { error: { code, message } }。不返回 Cookie、token、邮箱或其它用户凭据。

### 本人及管理端会员查询

- GET /api/v1/account/memberships：仅本人，输入只用 Bearer，不接受目标 ID。
- GET /api/admin/v1/users/:userId/memberships：管理员仅 role=user 目标，超管只读三角色；不存在 404 USER_NOT_FOUND，越权 403 FORBIDDEN。

两者返回 `{ data: { userId, memberships: [{ plan, active, expiresAt }], giftedPoints } }`。固定顺序 pro／max／lifetime 三项，无记录时 active=false、expiresAt=null；买断 active=true、expiresAt=null，过期的限时方案保留原日期。giftedPoints 是本轮一次赠点记录的总额，不伪称已经完成 AI 消费计费系统。只读同一快照，不刷新／清理会话、不写审计或修改会员。

### 创建兑换码

POST /api/admin/v1/redemption-codes，仅超管：

```json
{ "plan": "pro", "durationDays": 30, "count": 5 }
```

```json
{ "plan": "lifetime", "giftPoints": 1000, "count": 1, "expiresAt": "2027-12-01T00:00:00Z" }
```

Pro／Max 要求 durationDays 为 1–3650 整数，不赠 AI 点数；Lifetime 要求 giftPoints 为 1–1000000 整数，不接受时长。count 默认 1，范围 1–100。expiresAt 可省略／null，表示不自动过期；指定时必须为带时区且严格晚于当前时间的 ISO 8601。码有效期与开通时长分开。

201 返回 `{ data: { batchId, codes: [{ id, code }] } }`，本批同规则，码与创建审计同事务。只能此时复制原文；响应丢失无法再次查看，可按列表找到该批未用码并停用，不承诺创建请求自动幂等。

### 管理端列表、详情和停用

- GET /api/admin/v1/redemption-codes：仅超管，limit 默认20／最多100，offset 默认0／最多1000000；可按 plan、status（available／expired／disabled／redeemed）及 batchId 组合筛选。创建时间降序／ID 升序，同一只读快照包含 total。返回 `{ data: { codes, total, limit, offset } }`。
- GET /api/admin/v1/redemption-codes/:codeId：仅超管，UUID ID 查询，返回 `{ data: code }`；不存在 404 REDEMPTION_CODE_NOT_FOUND。
- PATCH /api/admin/v1/redemption-codes/:codeId/status：仅超管，正文 `{ disabled: true, reason }`，原因 trim 后 1–500 字符。未使用码（含过期）可停用；重复停用幂等、不覆盖原原因或重复审计。已使用 409 REDEMPTION_CODE_ALREADY_REDEEMED，不追溯撤会员。成功 `{ data: { id, disabled: true } }`，状态与成功审计同事务。

code 元数据包含 ID／批次、末四位、方案／时长／赠点、创建者与时间、码期限、停用时间／原因、核销者／时间及状态；只向超管返回，不含完整码／哈希。不开放编辑已发码的方案／额度、删除、恢复、批量停用或成员代核销。

### 本人核销

POST /api/v1/account/memberships/redeem，只用 Bearer 与 `{ code }`。不接受客户端方案、天数、点数、角色、用户 ID 或撤销选项决定权益。完整码只进正文，原始长度最多 128，格式不符 422。

成功 200：`{ data: { codeId, replayed, userId, memberships, giftedPoints } }`，会员／赠点为本次事务当前状态，不回放陈旧日期。同码本人重试 replayed=true，仍重查会话及资格，不重复写入；即使码期限后来已到期也可读取自己的核销成功结果。别人已用、未知、停用或过期统一 409 REDEMPTION_CODE_UNAVAILABLE，不披露核销者身份。已买断核销另一张有效买断码为 409 LIFETIME_ALREADY_OWNED，该码不消费。

买断幂等还要求当前一次赠点的来源码 ID、金额和核销时间与这张码一致；异常历史数据不能只凭“已拥有买断”就伪装为另一张码的本人成功重试。

先锁当前用户和会话，再锁码；同人不同码串行，同码不同人由数据库行锁决胜。Pro／Max 同类叠加，Lifetime 与赠点各最多一份。核销、会员、赠点、成功审计原子提交；异常或明确 COMMIT 失败回滚。成功前复查会话和码未跨过期。提交确认时断线仍可能结果不确定，客户端可用同码重试本人幂等，不承诺所有500都表示没有核销。停用／撤会话不追溯取消已经在执行的请求。

### 共用失败与限流

400 INVALID_JSON；401 UNAUTHORIZED；403 FORBIDDEN／EMAIL_NOT_VERIFIED；422 INVALID_REQUEST；429 RATE_LIMITED 带整数秒 Retry-After；未知库／SQL／保存或结构异常固定500 INTERNAL_SERVER_ERROR，不回显正文／底层错误。前置管理鉴权及事务内都复核当前角色／目标，不因旧会话或原生路由绕过。

Elysia 先校验正文再执行 beforeHandle；带伪造角色／操作者或其它不允许字段的创建请求可能先返回 422，不进入业务服务。合法正文仍受完整管理权限边界和事务内复核保护。本人查询／核销及造码／停用要求邮箱已验证；后台只读沿用当前管理角色／目标范围，可以查询获准的停用或未验证目标。

本轮核销每用户每进程60秒最多10次格式有效且符合资格的尝试；创建每超管60秒最多3次，失败与本人幂等重试也计入。无效格式／资格不消耗；不是分布式或跨用户总流量限制。查询／停用无需增加新的验证码或密码挑战。

## 数据与验证

新增会员、兑换码及一次性赠点三张实际业务表：会员按 userId＋plan 唯一；兑换码哈希唯一、记录全局唯一核销者；赠点按userId及来源码分别唯一。用 CHECK 限制限时／永久日期、码时长／赠点互斥及核销／停用字段完整性。新表权限由显式迁移保护，不修改原生用户字段、账号状态、会话或密码。

真实测试只使用 MEMBERSHIP_TEST_DATABASE_URL，必须等于 DATABASE_URL；仅允许 127.0.0.1、folinel_membership_test_[a-z0-9_]+，禁止查询参数及回退业务库。在独立空库显式应用迁移后运行 membership.integration.test.ts。SMTP 用替身，独立 Bun 服务器强制发送前拒绝真实 SMTP。

实现前先写可观察行为测试复现入口缺失，再补生成、权限、本人／后台只读、续期／共存、一次赠点／幂等、未知／过期／停用、同码／不同码并发、账户竞争、真实 SQL／COMMIT 回滚、表权限和独立 HTTP。同步 OpenAPI、索引和模块清单，完整回归后交付并停止。

## 核心代码与请求流程

| 文件 | 职责 |
| --- | --- |
| `apps/api/src/routes/memberships/index.ts`／`model.ts` | 本人／后台会员查询的路由与响应契约；不改原十一字段用户详情。 |
| `apps/api/src/routes/memberships/service.ts` | 只读快照、三项独立方案、一次赠点来源核验；事务内叠加期限或保存买断及赠点。 |
| `apps/api/src/routes/memberships/access.ts` | 复用 Better Auth 当前会话、现有用户／会话锁及成熟限流，保存后核验账号／会话未改变。 |
| `apps/api/src/routes/redemption-codes/index.ts`／`model.ts` | 超管生成／列表／详情／停用，以及本人核销入口。 |
| `apps/api/src/routes/redemption-codes/state.ts`／`service.ts` | 标准加密随机码、规范化哈希、只读元数据投影、动态状态、参数化组合查询、原子管理与核销。 |
| `apps/api/src/auth/permissions.ts`／`management-policy.ts` | 仅补明确的会员只读及超管码权限，原管理目标／角色规则保持。 |
| `apps/api/src/routes/account/index.ts`／`admin/index.ts` | 在原前缀挂载对应领域实例，不把业务复制到父路由。 |
| `apps/api/src/db/postgres/schema.ts`／`drizzle/0005_*`／`0006_*` | 三张持久业务表、约束、RLS 与客户端权限迁移，元数据由官方命令生成。 |

```text
超管生成码
  → 路由校验本次规则 + 管理权限
  → 事务：重新读取当前操作者，锁用户／会话，限流
  → 标准库生成秘密，只保存哈希／末四位／规则 + 创建审计
  → COMMIT 成功后才返回本批完整码

本人核销 { code }
  → 规范化秘密，只读取 Authorization Bearer
  → 事务：验证本人资格，锁本人／会话，限流，再按哈希锁码
  → 本人已用：核对来源，返回当前会员结果，不重复写入
  → 可用未用：标记核销，叠加对应 Pro／Max 或保存 Lifetime + 唯一赠点
  → 核验实际保存结果 + 成功审计，读取本次当前会员结果
  → 最后复核账号／会话及码未跨过期，此后不再读取业务数据
  → COMMIT 成功后才返回会员状态，密码／角色／旧会话不变
```

查询使用同一 REPEATABLE READ／READ ONLY 快照；分页和 total 共用 AND 条件，码时间到期不自动 UPDATE。停用使用用户／会话／码锁，已用码拒绝、重复停用不重复审计；不会追溯撤销已提交会员或赠点。

## 迁移与运行

- `0005_membership_redemption.sql` 由 `bun run db:generate --name membership_redemption` 生成：三表、方案枚举、唯一／外键／CHECK、索引和 RLS。
- `0006_membership_server_only_access.sql` 用官方 `drizzle-kit generate --custom` 生成空迁移后填写权限 SQL：撤销 PUBLIC 和已存在 anon／authenticated／service_role 的新表权限，不创建数据库角色。没有手改 `drizzle/meta/`。
- 从已有 `0000`–`0004` 继续应用，不删用户、密码、会话或旧审计，不需要重新清库。启动 API 不迁移；开发者确认目标、备份和配置后，显式运行：

```bash
bun run --cwd apps/api db:migrate
bun run dev
```

本轮只给明确隔离库应用迁移，没有读取／清理真实环境文件、迁移业务库、真实发信或创建收费资源。实际 SMTP／客户端与生产部署验收仍待安排。应用和认证库不记录底层错误；数据库／代理日志也必须禁止正文、Authorization、SQL 参数和失败行详情，不能把本地测试配置当成已完成生产日志验收。RLS／无客户端表权限不约束表所有者或数据库管理员，不宣称本轮审计已经防篡改／WORM 归档。

## 验证结果（2026-11-26）

- 先行三项测试先复现未实现入口 404，迁移后实现转为成功。
- `membership.test.ts`：62 项 HTTP／业务错误／权限／格式与标准随机秘密测试。
- `openapi.test.ts`：新增 12 项本轮契约检查；该文件共 25 项通过，七项入口、整数分页、时长／赠点互斥、只写秘密和无原生绕过均同步。
- `membership.integration.test.ts`：76 项真实 PostgreSQL 测试。含独立方案／续期／夏令时固定天数、资格与目标复核、同码／不同码竞争、唯一赠点和来源、停用竞争、真实触发器／CHECK／审计失败、生成／停用／核销的 COMMIT 阶段失败回滚、只读快照与实际数据库客户端权限拒绝。独立 Bun HTTP 使用公开密码登录返回的签名 Bearer 验证完整流程，SMTP 发送前阻断。
- 最终会员读取期间跨码／会话期限的两项回归先复现错误成功，随后把过期复查移到最后业务读取之后，两项均转为通过。独立 HTTP 用例共享 30 秒 AbortSignal 以终止请求／子进程，测试上限 60 秒，避免并行密码哈希／Bun 启动触发默认 5 秒超时后与数据清理竞争；不是修改生产 API 超时。
- 最终完整回归共 **1241 项通过**：684 项常规＋557 项十二组隔离库；既有账号与用户管理 1091 项保持，本轮共新增 150 项。
- Bun 1.4.4、Node.js 24.22.1 与 PostgreSQL 18.7；类型检查、lint、构建、OpenAPI 源码／产物一致性和 Drizzle 无进一步 schema 差异检查通过。

普通 `bun run test` 只运行常规套件，隔离库测试默认跳过，不能将 skipped 算作通过。独立会员库需显式设置非空 `MEMBERSHIP_TEST_DATABASE_URL`，数据库符合前述白名单、业务表为空并先应用迁移后，再运行：

```bash
DATABASE_URL="$MEMBERSHIP_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/membership.integration.test.ts
```

十二个隔离库业务数据已清理，保留域名种子及全部迁移；临时约束／触发器／函数／角色、连接及 HTTP 子进程无残留，自建 PostgreSQL 已停止。检查日志没有完整兑换码、哈希、Bearer、SQL 参数或失败行详情。与本轮开始前基线相比，原账户实现、原测试、客户端源码、依赖、旧迁移及其它范围外文件保持，不丢弃既有未提交工作。

本模块核心 API 已完成并停止。剩余仅为另行授权的客户端接入／真实环境验收，以及尚未确定或未实现的具体权益、设备限制、同步和 AI 消费，不提前创建对应框架、路由或付费资源。
