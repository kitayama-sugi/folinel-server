# 跨设备同步通知：持久变更版本

## 当前步骤（2026-11-27）

用户已选择第一版：同账号设备共享一套 WebDAV 或 S3 同步库，客户端上传成功后主动上报，只通知“有变化”并维护服务端最新通知版本。**本持久版本步骤已完成**：51 项契约、72 项本步隔离库及当步 1512 项完整回归通过，收尾完成。随后独立授权的 [SSE 服务端步骤](api-sync-notification-stream.md)也已完成，本步历史结果不代表实际客户端云端同步已经完成。

不实现内容服务端读写、云端访问／回调、存储凭据保管、通知中心／已读消息、后台系统推送、客户端改造或新会员权益。备份仍暂缓。通知是加速信号，不是实际云端数据、上传证明或防 Hook／逆向方案。

## 第三方能力核对

2026-11-27 核对现有依赖及官方文档，沿用 Better Auth／Drizzle adapter 1.7.18（MIT）、Elysia 2.0.0-rc.3／@elysia/openapi 2.0.0-rc.1（MIT）、Drizzle ORM 0.45.2（Apache-2.0）、pg 8.23.1／Zod 4.6.7（MIT）、rate-limiter-flexible 11.5.0（ISC）、Drizzle Kit 0.31.10。已在 Node.js 24.22.1／Bun 1.4.4／PostgreSQL 18.7 完成本步类型、隔离 SQL 和真实 HTTP 验证，不升级或新增应用依赖。

- 官方 Better Auth 继续负责 Bearer／会话；通知目标从服务端当前 user ID／设备关联决定。复用 `requireAccountSession`、同序用户锁和当前会话锁，不自制认证或让客户端提供身份／角色。
- Drizzle 参数化查询、`onConflictDoUpdate`、`returning` 与 PostgreSQL 用户锁／事务负责每账号最新版本。仅补业务计数和保存后核验，不另写通用持久队列。
- PostgreSQL `bigint` 与 Drizzle `mode:'bigint'` 支持完整有符号 64 位范围；JSON 用规范十进制字符串，不能转成 JavaScript number 丢失 2^53 之后的精度。版本不用全局 sequence，所有本账号发布持同一用户锁，回滚不留本账号版本空洞。
- rate-limiter-flexible 的 Memory／RateLimiterRes 负责固定窗口及整数秒重试提示，不手写限流计数。内存限流按进程；多进程／多实例的共享限流须后续独立核对，不能宣称已有集群防护。
- 当时已核对 Elysia 官方 `sse` 导出，PostgreSQL LISTEN／NOTIFY 只作在线唤醒而非离线历史；该持久步骤没有建立实时监听／连接管理，后来独立完成的服务端结果见 [SSE 步骤](api-sync-notification-stream.md)。React／Flutter 可用带 Bearer 的 HTTP JSON 接入持久接口；实际 SSE 客户端／代理仍待验证，不把默认浏览器 EventSource 当作能任意设置 Authorization 的接口。
- Redis、任务队列与逐对象事件日志不是本步需要的能力，不因实时通知引入整套框架；服务器不调用 WebDAV／S3 SDK 或传输正文。

依据：[Better Auth 会话](https://www.better-auth.com/docs/concepts/session-management) · [Drizzle bigint](https://orm.drizzle.team/docs/column-types/pg#bigint) · [Upsert](https://orm.drizzle.team/docs/insert#on-conflict-do-update) · [事务](https://orm.drizzle.team/docs/transactions) · [PostgreSQL 18 NOTIFY](https://www.postgresql.org/docs/18/sql-notify.html) · [Elysia 2 流式响应／SSE](https://next.elysiajs.com/essential/handler.md) · [限流官方 API](https://github.com/animir/node-rate-limiter-flexible#api)。官方示例中的请求／token 日志不能照搬。

## 本步接口与资格

| 方法／路径 | 行为 |
| --- | --- |
| `POST /api/v1/account/sync-notifications` | 客户端云端上传成功后，无正文上报变化。服务端将本人通知版本从 0／原值增加 1，返回最新版本及服务端接受时间。 |
| `GET /api/v1/account/sync-notifications?afterVersion=0` | 只读获取本人最新版本，并判断是否大于客户端已完成同步的位置；`afterVersion` 可省略，默认 `0`。 |

三角色只管理自己的同步信号，需要有效、已绑定且未停用／非代登录的原 Bearer，不要求近期登录、密码或 OTP；不新增 Pro／Max 同步权益判定，沿用现有设备授权。只接受认证头，不用 Cookie 或设备秘密覆盖主体。不存在后台通知／他人 user ID 入口、按对象记录、版本重置／删除或确认他人进度的接口。

发布没有业务正文，客户端须省略 body；正文、上传路径／URL、对象、凭据、user ID、设备 ID、角色和期望版本不作为输入。路由关闭解析，存在正文流则返回 422，不读取／保存用户内容或等待上传。普通 HTTP 空正文（如 `Content-Length: 0`）按运行时 framing 识别；不要发送 JSON `null`／`{}` 或分块正文。仅 GET 的 `afterVersion` 是客户端输入的通知比较位置，不是服务端写入值。

### 发布响应

```json
{
  "data": {
    "version": "1",
    "changedAt": "2026-11-27T00:00:00.000Z"
  }
}
```

首次从 `1` 开始；每次成功提交增加 `1`，同账号并发发布串行，不被其它账号影响。响应只有通知版本和服务端接受时间；不返回 user／device ID、token、Cookie、正文、存储地址或凭据。发布不改变账号、密码、角色、会话、设备或会员，不为每次高频信号追加关键身份审计。

同次上传重试可产生另一个版本，允许合并信号，不承诺每条通知逐条送达或 exactly-once。明确保存／提交失败回滚版本；COMMIT 确认或传输断线可能结果不确定，客户端可重查或重报，不把任何 500 都当作未提交。

### 查询响应

```json
{
  "data": {
    "version": "12",
    "changedAt": "2026-11-27T00:00:00.000Z",
    "hasChanges": true
  }
}
```

只返回最新状态，不回放逐条对象变更。客户端位置小于最新版本为 true，等于为 false；首次尚无上报为 `{ data: { version: "0", changedAt: null, hasChanges: false } }`，查询不会创建行或刷新／修改会话。前置设备认证可能独立处理到期／旧会话，仍不属于本查询的业务写入。

版本取 `0` 至 `9223372036854775807` 的规范十进制字符串，不接受负数、前导零、指数、小数、空白或越界值。合法但大于本账号最新值返回 `409 SYNC_NOTIFICATION_VERSION_AHEAD`，不静默跳过未来变化；可能是账号／本地状态用错或恢复后需重新比对云端，再重新建立客户端位置，不提供服务端版本回退接口。

`afterVersion` 只接受一个值，重复参数拒绝。查询返回该次认证／读取快照；并发上报可能在本次快照之后提交，由下一次查询发现。撤销后的新请求被拒绝，但不能撤回已经通过认证并执行中的读取，不宣称该接口是在线状态或实时通道。

## 发布／恢复语义与安全

```text
A 使用现有协议成功上传到 WebDAV／S3
  → 原 Bearer 调用发布 API
  → 资格／设备／限流 → 同一用户锁下重新鉴权
  → 原子增加最新通知版本 → 核验账号／会话未变及期限 → COMMIT

B 启动或重新上线
  → 原 Bearer 查询 afterVersion=本地已完成同步的位置
  → 有新版本时，用既有协议比对并拉取云端最新数据
  → 完成拉取／合并／本地保存后，才保存本次查询对应的通知位置
```

- “通知已接收”不等于“云端数据已同步”。拉取期间收到更高版本不得直接推进完成位置；需要保留再次同步的信号。自己的上传回执也不自动证明已拉取其他设备并发变化，不能盲目确认账号最新版本。
- 版本 `0`／hasChanges=false 不证明云端为空或没变化；首次使用仍需云端比对。用户可直接修改自己的私有云，客户端也可能在上传与上报之间崩溃；两者不是跨服务器原子事务，上报失败须重试，启动／必要的周期云端比对仍是兜底。
- 本步服务器不校验实际上传或同一账号的设备是否真的配置相同云端目标；不存云端凭据。合法会话持有者可伪造自己的信号，不能声称粒度、设备秘密或签名可阻止所有 Hook／逆向。服务器只约束权限／归属、版本输入和资源使用，不给他人账号或权限作伪造入口。
- 通知流量小不等于实际同步流量小；客户端增量协议／索引需独立设计验证。本步不因信号接口擅自改客户端或内容存储。

## 资源限制与失败

- 发布：当前设备每进程 60 秒最多 30 次，本账号最多 60 次；查询分别为 120／600 次。身份来自原有效会话，不能通过伪造 deviceId／userId 换键。已进入限流的失败尝试也可消耗额度，发布／查询使用独立额度，不把资源保护当作新会员台数策略。
- 429 带 `Retry-After` 整数秒；同进程窗口、并发竞争与重启重置均须明确，多实例共享限流未实现。后续 SSE 不得让每个客户端占用长时间数据库事务／独立常驻连接，也不将本步查询配额冒充实时连接控制。
- 本步限流在有效身份后消费，保护信号发布／查询资源，不替代服务器入口的连接、请求大小、全局／IP 或多实例防护；无效认证仍需官方会话查询，不能宣称已有完整 DDoS 防护。
- 无有效／绑定会话 401，停用／代登录资格 403（已撤销则 401），合法位置超前 409，正文／版本格式无效 422，限流 429，未知 SQL／保存核验／COMMIT／版本范围耗尽为脱敏 500。所有响应 `Cache-Control:no-store`，无凭据，不回显 SQL、异常或输入。

## 数据与迁移边界

只新增 `sync_notification_state`：每 user ID 至多一行，包含最新正 bigint 版本和有限时间戳；无历史、正文、路径、云凭据、会话 token、角色或客户端提交版本。启用 RLS 并撤销客户端表权限。账号 FK 的清理由受控数据库删除处理，本步没有用户删除或版本删除接口。

官方工具生成 `0009_sync_notification_state.sql` 与自定义权限迁移骨架 `0010_sync_notification_server_only_access.sql`，本步填入并验证权限 SQL，沿用项目 PUBLIC／已存在 anon、authenticated、service_role 的撤权方式，不手改生成元数据。部署者须核对与既有 server-only 表相同的服务端访问路径，不能默认客户端 service_role 可用。RLS 不约束表 owner、超级用户或 BYPASSRLS；撤权仍按表权限生效，包括非 owner 的 BYPASSRLS 角色，但不能阻止 owner／超级用户或另行获表访问的 BYPASSRLS，更不是防篡改归档。

已先设计 schema，通过官方 Drizzle 工具生成结构／权限迁移并审查；没有手改 `drizzle/meta/`、自动迁移业务库或清空既有账号、会话、会员。真实行为只使用显式隔离测试库，SMTP／云端不真实调用。源码／OpenAPI／文档已同步。

## 核心文件与运行

| 文件 | 职责 |
| --- | --- |
| `apps/api/src/routes/sync-notifications/index.ts` | 本人 POST／GET、关闭正文解析、只转发原 Bearer／位置、固定错误与 OpenAPI。 |
| `apps/api/src/routes/sync-notifications/model.ts` | 版本字符串、时间／初始空值、固定响应字段、逐状态错误和 Retry-After。 |
| `apps/api/src/routes/sync-notifications/service.ts` | 复用官方认证和限流；发布持用户／会话锁、重新认证、原子 upsert 及保存／保留性核验，查询只读快照。 |
| `apps/api/src/routes/account/index.ts` | 将两个接口挂在既有本人前缀，不增加后台入口。 |
| `apps/api/src/db/postgres/schema.ts`、`apps/api/drizzle/0009_sync_notification_state.sql`／`0010_sync_notification_server_only_access.sql` | 三列单账号最新状态、正 bigint／有限时间约束、账号 FK、RLS／客户端撤权；原表和数据保留。 |
| `apps/api/tests/sync-notifications.test.ts`／`sync-notifications.integration.test.ts` | 契约、权限、并发、精度、限流、只读与回滚，以及真实 PostgreSQL／Bun HTTP 行为。 |
| `apps/api/tests/fixtures/sync-notification-server.ts` | 独立本机 HTTP 夹具；强制隔离库、禁止真实 SMTP，仅输出端口，结束关闭 HTTP／连接池。 |

既有 `auth/config.ts`、`management-policy.ts` 和 `plugins/device-access.ts` 不改写，继续负责官方 Bearer、当前用户／设备归属及原设备认证策略；没有新增 DI、框架或通用队列。

开发者确认 `DATABASE_URL` 指向目标及服务端权限后，显式执行 `bun run --cwd apps/api db:migrate`；会应用尚未应用的既有迁移及本步 `0009`／`0010`，**不是清库命令**。然后在 workspace 根目录 `bun run dev`。本次只在隔离测试库应用，业务库没有代迁移或部署；客户端设备头接入仍是前置待办。

真实测试要求 `SYNC_NOTIFICATION_TEST_DATABASE_URL` 指向本机 `folinel_sync_notification_test_` 前缀的隔离空库，并与 `DATABASE_URL` 完全一致，无 URL query；不允许回退到业务库。先在该隔离库显式应用 `0000`–`0010`，再在 workspace 根目录执行：

```bash
DATABASE_URL="$SYNC_NOTIFICATION_TEST_DATABASE_URL" DATABASE_SSL=false \
  BETTER_AUTH_SECRET=isolated-sync-test-secret-at-least-32-characters \
  BETTER_AUTH_URL=http://127.0.0.1:8787 SMTP_FROM=invalid@example.test \
  bun --no-env-file run --cwd apps/api test tests/sync-notifications.integration.test.ts
```

路由契约测试运行 `bun run --cwd apps/api test tests/sync-notifications.test.ts`；未设置专用隔离库变量的常规测试会跳过真实库组，不能把跳过计为通过。实际 WebDAV／S3、客户端安全保存和大陆网络均不由本机／替身测试验收。

## 验证结果（2026-11-27）

- 先行三项契约以未实现路由的 404 失败；先补行为测试，再实现当前接口。最终 51 项契约与 72 项本步隔离库均通过，包含三角色本人范围、正文不解析、输入／输出白名单、初始只读、账号隔离／两设备共享、重试合并、并发递增、2^53 之后精度与 bigint 上限、超前位置、原会话／设备策略及在途过期。
- 四类配额、同安装重登／多设备账号配额、并发争用最后额度、失败消耗额度、库未知错误、真实 INSERT／UPDATE／延迟 COMMIT 回滚、静默漏写和计数／保存核验、账号／会话保留、锁后重鉴权、并发只读快照、有限但超出标准 JSON 时间范围均验证。独立 Bun HTTP 接受省略／普通空正文、拒绝 JSON／未知正文，重启后原 Bearer 仍读取持久最新版本。
- 786 项常规测试通过；常规运行跳过的 726 项真实库测试随后在十五个明确隔离库分别全部通过，**共 1512 项，无失败**。本步 51／72 项已包含在总数中，不重复计数。
- 两份新迁移只在隔离环境显式应用；原设备版保留库的三角色、凭据、绑定／未绑定会话、Pro／Max／Lifetime、兑换／一次赠点、验证码／审计和既有表权限逐字节保留。验证默认宽权限后 PUBLIC／三个既有客户端角色撤权，包括非 owner BYPASSRLS 角色的表权限拒绝；临时重授 authenticated 读写权后 RLS 仍无可见行、不可造版本，权限 SQL 重跑不改状态。
- workspace typecheck、lint、build、OpenAPI 生成／全文源码与产物一致性和 Drizzle 无进一步 schema 差异检查通过。200 个步骤起点文件没有本步删除；原认证／设备／会员实现、旧迁移／快照、依赖及客户端源码保持，新增只有本功能、两份官方迁移／元数据和明确父路由／schema／文档变更。
- 十五个行为库及两个迁移保留库的业务测试数据、临时对象／角色、连接已清理，HTTP 子进程关闭，本次 PostgreSQL 已停止；域名种子／迁移保留。业务库未操作，不部署、不真实发信、不访问用户云端、不创建收费资源；既有未提交工作保留，本步尚未提交或推送。

## 本模块进度

- [x] 第一版范围：客户端成功上传后主动报告，同账号单一同步库，只保存最新信号版本。
- [x] 本步版本发布／查询、schema／迁移、权限、并发／回滚及隔离 Bun HTTP 验证；51 项契约、72 项本步隔离库、1512 项完整回归通过，收尾完成。
- [x] 后续独立授权的 SSE 服务端已完成：持续鉴权、重连最新状态、信号合并、共享资源、背压／取消／故障清理；81 项契约／资源、48 项本步真实库及 1641 项完整回归通过。 [该步契约与验证](api-sync-notification-stream.md)
- [ ] 客户端 WebDAV／S3 比对／上传／拉取／完成位置保存与真实网络验收；不把后端测试当作这些已经完成。

本持久步骤曾交付并停止，随后用户独立授权的 SSE 服务端也已交付；实际客户端、云端访问／比对和真实代理仍待确认，不自行连续实现其它模块。
