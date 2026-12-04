# 同账号同步通知：SSE 实时通道

## 当前 SQLite 实现与容量修复（2026-12-04）

2026-12-04 正式部署：补丁提交 `b764d6a` 已推送并由服务器拉取发布，`SYNC_STREAM_MAX_CONNECTIONS=1024`。100／300／500 人双设备公网轻负载复测全部通过，500 人在线、25 人持续修改时对端读取 p95 2.533 秒／p99 3.171 秒；临时账号已清理，原有数据完整性审计完成。测试经正式 HTTPS／Caddy，压测机使用 FlClash TUN，非真实 Flutter 端到端测量；不代表全员高频写入容量。[部署与公网复测报告](production-sync-capacity-2026-12-04.md)

以下说明覆盖本文后面的 PostgreSQL 历史实现。当前运行时是单实例 SQLite，提交后通过进程内事件唤醒；版本和会话资格始终重新读取数据库。

- 通知查询复用已有 `p-queue`，最多 4 个任务进入共享事务入口，避免周期复核同时填满 SQLite 的 32 个等待位。取消／停服后的排队任务不再访问数据库。
- Better Auth 与官方 Drizzle adapter 负责解析 Bearer 和读取会话。只读认证实例复用，`AsyncLocalStorage` 将每次调用绑定到调用方事务，adapter 按事务管理；不缓存账号、会话、权限或最新版本，不开启 Cookie 会话缓存、续期或过期清理。
- 内容库的设备策略与内容读写共用一个 SQLite 事务，全局请求钩子跳过已自行检查的内容库和 SSE 入口。被清退设备的请求先提交撤销／审计，再返回 401；原有跨账号隔离、Free 两台与 Pro 到期策略继续生效。
- 周期复核按会话上次成功检查的时间分散，每秒检查距上次是否已满 10 秒，避免所有连接同一时刻排队。心跳仍为 5 秒，业务信号发出前仍复核资格；会话到期在发送前再次检查。队列等待不是固定延迟保证。
- `SYNC_STREAM_MAX_CONNECTIONS` 控制单实例全局活动及正在建立的连接数，默认 **256**，允许 1–4096 的整数，配置无效时拒绝构造服务。500 人双设备的隔离测试使用 **1024**；调高连接上限不等于提高同步写入吞吐。单设备／单账号活动连接与开流频率限制保留。

前一轮隔离验证时没有数据库迁移、依赖升级或生产服务部署。新增真实 SQLite 的 100 账号／200 会话集成测试、队列取消、1000 条连接上限和事务隔离／撤销／过期测试。完整 API **41 文件、1303 项**以及类型检查、lint 通过。原服务器隔离实例通过 500 人双设备在线、25 人持续修改的场景：1280 次修改全部对端覆盖，HTTP 错误和重连均为 0，常规读取 p95 2.58 秒／p99 2.86 秒。100 人全员高频突发仍未通过。前一轮测试走 SSH 转发；正式部署与公网复测见本节开头的新记录，不能把轻负载结果作为所有写入负载的保证。

## 当前步骤（2026-11-27–28）

用户已独立确认继续完成 SSE 前台实时通道。已有[持久版本上报／比较查询](api-sync-notifications.md)不变，本步增加同账号在线信号、断线恢复、持续资格检查和连接资源清理。**本步服务端已完成**：81 项契约／资源测试、48 项本步真实库及 1641 项完整回归通过；资源收尾完成，不把本地验证当作实际客户端／代理验收。

2026-11-28 工具服务器重启曾中断完整真实库回归，并清掉 `/tmp` 的测试集群／工具链／manifest；代码和 OpenAPI 保留，原测试进程已退出。同版 PostgreSQL 18.7 在 `/tmp/opencode` 重建，官方归档 SHA-256 已核验，构建工具只临时解包、不安装系统服务；十六个新隔离库显式应用现有 `0000`–`0010` 并核验空白起点，已从头全部验证并清理／停止。不回退到业务库，不把中断／跳过的组计为通过。

只实现服务端；不改 Flutter／React、不访问用户 WebDAV／S3、不保存正文／存储凭据、不新增已读确认／逐对象历史、后台推送、后台通知权限或会员同步权益。备份仍暂缓。SSE 只是加速信号，不是上传证明、实际同步或防 Hook／逆向方案。

## 第三方能力核对

2026-11-27 核对现有 Better Auth／Drizzle adapter 1.7.18（MIT）、Elysia 2.0.0-rc.3／@elysia/openapi 2.0.0-rc.1（MIT）、pg 8.23.1／Zod 4.6.7（MIT）、Drizzle ORM 0.45.2（Apache-2.0）、rate-limiter-flexible 11.5.0（ISC）。不新增／升级应用依赖，本步 Node.js 24.22.1、Bun 1.4.4、PostgreSQL 18.7 的具体行为须用类型、真实隔离库与独立 HTTP 验证。

- Elysia 官方 `sse` 支持单个事件以及 generator／ReadableStream。锁定发布源码 `dist/adapter/utils.mjs` 使用 `pull`，typed SSE 的高水位为 0；负责标准事件格式、响应和取消，不手写 SSE 协议或用 v1 插件。
- 单纯 async generator 的 `return()` 不能打断正在等待的任意 Promise。本步用原生 `sse(ReadableStream)`，业务源 `pull`／`cancel` 与请求 AbortSignal 唤醒同一等待槽，避免断线后仍留挂起订阅；业务只补最新信号合并、授权和配额。
- `pg.Client` 原生处理 LISTEN、notification／error／end 事件及连接关闭；PostgreSQL `pg_notify` 在原发布事务中发出，仅 COMMIT 后交付，回滚不唤醒。先完成 LISTEN 再在新快照读取状态，避免建连漏报窗口。通知不是持久存储，最新版本仍来自既有表。
- `pg-listen` 已核对：npm 1.7.0 为 2020 年发布，peer 为 pg 7／8，发布基线 Node.js 12／TypeScript 3；官方 README 的健康检查／自动重连不是本步需要的行为，也未提供当前 Bun／Node.js 24 验证。此处沿用维护中的原生 pg：监听失败时关闭流，客户端限流重连后重新 LISTEN／读最新状态，不另写通用数据库自动重连框架。
- Better Auth 继续解析原 Bearer／查询当前会话，关闭刷新及清理；复用 `requireAccountSession` 与原设备策略。既有设备检查增加明确 database 参数以便共享 SSE 查询池，不改业务规则或原生会话格式。
- rate-limiter-flexible 负责开流尝试固定窗口；活动连接数来自实际已授权租约，不手写通用限流算法，不把连接资源配额当作设备／会员权益。
- 当前 OpenAPI 插件按 runtime schema 的 primitive 返回固定 `text/plain`，且生成 responses 会覆盖 detail.responses；仅设置 header 不能正确描述 SSE。使用公开 `toOpenAPISchema` 获取真实路由契约，通过官方 documentation.paths 覆盖本入口的 200 MIME 为 `text/event-stream`，保留同一份参数／错误 schema，不改库或请求时读源码。
- 线路上的 200 是事件文本，TS 返回值却是原生 SSE 流。成功 schema 复用带 TypeBox 标志的 `t.Unknown` 做流式透传，`t.Unsafe` 仅补明确的流类型，不把 ReadableStream 冒充普通字符串返回。事件由有类型的源投影固定字段，版本／时间由业务快照核验；命名事件模型用于契约说明，不宣称框架逐块执行 JSON 响应验证。普通错误仍使用逐状态 schema。

依据：[Elysia 2 SSE／取消](https://next.elysiajs.com/essential/handler.md) · [OpenAPI](https://next.elysiajs.com/patterns/openapi.md) · [pg Client 事件／超时](https://node-postgres.com/apis/client) · [pg 连接池](https://node-postgres.com/apis/pool) · [PostgreSQL LISTEN 建连顺序](https://www.postgresql.org/docs/18/sql-listen.html) · [NOTIFY 事务／权限边界](https://www.postgresql.org/docs/18/sql-notify.html) · [pg-listen 发布元数据](https://registry.npmjs.org/pg-listen/latest) · [pg-listen 官方说明](https://github.com/andywer/pg-listen)。官方日志例子不得照搬。

## 接口与资格

`GET /api/v1/account/sync-notifications/stream?afterVersion=0`

- 三角色只用本人原有效、已绑定 Bearer；停用／代登录拒绝，不要求近期登录、密码、OTP 或设备秘密。Cookie、客户端 userId／deviceId／角色不能选择主体；不增加后台入口或新会员权益。
- `afterVersion` 可省略；可选 `Last-Event-ID` 仅作重连位置提示。两者都须是 `0–9223372036854775807` 的规范十进制字符串，拒绝前导零、重复查询参数、空白、指数／小数和越界。显式 query 优先于 header；两者省略按 0。选择的位置大于当前最新值为原 `409 SYNC_NOTIFICATION_VERSION_AHEAD`。
- 无请求正文，关闭解析。成功的传输类型为 `text/event-stream; charset=utf-8`，所有响应不缓存，成功带 `X-Accel-Buffering: no`；不发布 Cookie／新 token、内部用户／会话／设备 ID、通知总线键、SQL、正文或云凭据。
- 每次建连／重连**总会发送最新状态**，即使等于提供的位置；不会因自动 Last-Event-ID 跳过尚未完成的实际同步。位置不是服务端确认状态，也不写入数据库。

### 状态／变更事件

```text
id: 12
event: sync-notification
retry: 3000
data: {"data":{"version":"12","changedAt":"2026-11-27T00:00:00.000Z"}}

```

首次无上报仍发 `version:"0"`／`changedAt:null`。ID 与 data.version 相同，始终为字符串；连接内只发送增加的最新版本，允许合并／跳过中间信号，不承诺每个上报逐条交付。上传者自己的连接也可收到信号，不能拿自己的上报回执确认其他设备的变化。

### 心跳与结束

每 5 秒可发送 `event: heartbeat`／`data: {"data":{}}`，无 id，不推进位置。心跳不表示云端一致或会话永久有效。

流开始后检测到资格失效、服务器不可用或资源到期，可发送一次固定 `event: sync-error`／`data: {"error":{"code":"...","message":"..."}}` 后结束；码仅为 `UNAUTHORIZED`、`FORBIDDEN`、`SYNC_NOTIFICATION_STREAM_UNAVAILABLE`、`SYNC_NOTIFICATION_STREAM_CLOSED`。客户端主动取消时直接清理，不额外发事件。已经写出／被网络缓冲的信号不能收回。

尚未发出流响应时，资格为 401／403、位置超前 409、输入无效 422、限流／资源不足 429（整数秒 Retry-After）、监听／查询不可用 503、框架未知错误为脱敏 500，仍用项目 JSON 错误；不能在 200 流开始后再改变 HTTP 状态。

## 提交、持续鉴权与恢复

```text
POST 本人变更上报
  → 既有同用户锁／原 Bearer／会话复核
  → 更新并核验最新通知状态
  → 同事务 pg_notify(固定频道, 本账号 SHA-256 总线键)
  → 最后复查会话期限 → COMMIT
  → 在线监听收到唤醒，接收者再次从数据库认证并读取最新状态

GET SSE
  → 既有前置设备认证 → 位置校验／本人资格 → 连接额度
  → 当前应用共享 LISTEN 完成
  → 新快照再次认证并读取最新状态 → 发送初始信号
  → 在线唤醒／定期复核，只发送可合并最新状态

断线重连
  → 用本地已完成实际同步的位置重新连接／GET 比较
  → 仍读当前最新状态，不依赖断线期间的 LISTEN 历史
  → 客户端自行比对／拉取／合并／本地保存后才推进完成位置
```

- 每个数据事件输出前使用官方会话与原绑定身份复核；后台每 10 秒复核有效主体与最新状态，亦处理漏唤醒。完全相同原 Bearer／会话的多个连接共用检查，同账号设备策略共用一轮检查。会话自然到期在本地期限及发送前复查；撤销／停用／同设备重登／Pro 到期缩减在下一次检查关闭对应流，不宣称已有瞬时撤销广播。
- 资格来自当前 PostgreSQL／原绑定关系，不用请求声明或通知 payload。业务检查不刷新会话、密码、邮箱或会员；原到期／旧会话策略的必要撤销与审计仍可独立发生，通知不是豁免入口。
- NOTIFY payload 是固定长度的账号 SHA-256 总线键，只有唤醒含义，无 token、正文或权威版本。PostgreSQL 通知对数据库用户可见、频道没有业务行级权限；可伪造唤醒不等于能伪造版本或获得他人信号。库内最新状态与当前身份复查才决定输出，不把哈希当认证、防逆向或防篡改保护。
- 上传与通知服务器仍不是跨系统原子事务。私有云直接修改、上传后未上报或客户端崩溃仍需重试与云端比对兜底；SSE 收到／Last-Event-ID 不能当作实际同步完成。

## 资源与运行边界

- 当前应用共用 1 条 LISTEN 连接与 1 个最大 1 连接的短查询池；已有业务池不变，通常每进程一个 app，额外最多 2 个 PostgreSQL 连接。专用池／监听连接等待 5 秒、statement_timeout 5 秒、驱动 query_timeout 6 秒、空闲事务 10 秒；不从原业务池永久借走唯一连接，不为每台设备占数据库连接或长事务。
- 开流的既有全局前置设备检查仍短暂使用原业务池，之后实时复核全部使用专用池；没有擅自改变其他 API 的池／超时配置。开流仍可能受原前置检查、业务池排队和整机调度影响，不能把专用池期限当作整个请求的硬总期限。
- 资源按 app 维护，空闲／最后订阅退出后释放；数据库监听失败关闭流，不静默宣称实时仍有效。重连先完成旧资源释放，再新建监听和读取；多 app／进程各有自己的配额和 2 连接资源，不宣称已有集群共享限流。
- 开流：每进程每设备 60 秒最多 6 次、每账号 30 次已进入限流的尝试；失败也可消耗。活动连接最多每设备 2、每账号 16、每 app 256；超额拒绝新连接，不挤掉旧连接，不撤销设备／会话。这是传输资源限制，不改免费／Pro／Lifetime 台数规则或 Max 权益。
- 每连接最多保留一份最新待发信号／唤醒标记，原生背压按需读取，不累积事件历史。持续 30 秒无下游读取需求的连接关闭；这不是不可伪造物理网速检测。单次连接最长 30 分钟，客户端可限流重连再读最新状态。
- 正常心跳为 5 秒，授权／状态补查为 10 秒；专用数据库调用超时会关闭流。延迟还取决于调度、数据库和网络，不承诺硬实时或无限低延迟。连接配额是资源上限，不是低配服务器承载 256 个真实主体的性能基准；没有全局 DDoS／IP 防护、后台系统推送或真实大陆网络验收。
- LISTEN 要求直连 PostgreSQL 或会话级连接复用，不把事务池模式当已兼容；只用现有 DATABASE_URL／SSL／CA 配置，不关闭证书验证或另存凭据。代理须允许流式输出、关闭本路由缓冲／压缩并安排合适超时；本机 HTTP 测试不能代替真实代理验收。
- 应用停止使用 `app.stop(true)` 关闭长连接再执行 onStop 资源清理；锁定 Bun adapter 的默认优雅 drain 在 onStop 前等待活动请求，不能只靠后置 onStop 打断无限长流。该步不擅自部署 systemd、代理或改客户端。

## 数据与验证环境

复用 `0009`／`0010`，不新增 schema、迁移或扩展；只在原发布事务增加原生 NOTIFY。迁移仍需开发者显式应用，业务库／云资源不操作。

先写契约与测试，验证本人／三角色／绑定／期满／撤销／停用／到期缩减、初始及重连位置、并发发布、commit 后交付／回滚不交付、假的 NOTIFY、建连顺序、精确 bigint、共享资源／租约竞争／背压／主动取消／等待取消／超时／停服、实际 Bun HTTP 与跨进程；SMTP 替身，不发真实邮件。真实测试只允许显式本机 `SYNC_STREAM_TEST_DATABASE_URL`（`folinel_sync_stream_test_` 前缀），必须与 DATABASE_URL 相同且起始空库。

## 核心文件与运行

| 文件 | 职责 |
| --- | --- |
| `apps/api/src/routes/sync-notifications/stream.ts` | 每 app 创建 SSE 路由；只转发原认证头／位置／取消信号，区分开流前 JSON 错误与原生 SSE 成功，注册 onStop。 |
| `apps/api/src/routes/sync-notifications/stream-hub.ts` | 管理共享账号／会话检查、实际连接租约、官方内存限流、最新信号合并、心跳／期限／取消／失效与空闲清理。 |
| `apps/api/src/routes/sync-notifications/stream-runtime.ts` | 懒创建专用 pg LISTEN 客户端和最大 1 连接的 Drizzle 查询池，复用原 SSL／CA，设置期限并关闭资源，不打印驱动细节。 |
| `apps/api/src/routes/sync-notifications/channel.ts` | 固定频道及账号命名空间 SHA-256 总线键；只用于唤醒，不作为凭据。 |
| `apps/api/src/routes/sync-notifications/service.ts` | 原发布事务内追加 pg_notify，提交前再次核验期限；只读流快照重新认证本人／原绑定身份并读取权威最新状态。 |
| `apps/api/src/routes/sync-notifications/model.ts` | 复用规范十进制版本，声明 Last-Event-ID、三种事件 data 模型和固定开流失败。 |
| `apps/api/src/app.ts`、`apps/api/src/auth/config.ts` | app 挂载独立实例并精确覆盖 SSE 文档 MIME；原设备策略增加明确 database 参数供专用池复用，原调用默认不变。 |
| `apps/api/tests/sync-stream.test.ts`／`sync-stream-hub.test.ts`／`sync-stream.integration.test.ts` | 路由契约、资源／竞态和真实认证／SQL／跨进程 HTTP；独立 HTTP 入口为 `tests/fixtures/sync-stream-server.ts`。 |

目标环境已由开发者显式应用 `0000`–`0010` 后，在 workspace 根目录运行 `bun run dev`；本步不自动迁移或部署。已有环境的未应用迁移仍须先确认目标／服务端权限再由开发者执行，不能把 SSE 当作跳过 `0009`／`0010` 的入口。

最小连接示例（`BEARER` 是原有效绑定会话，勿把真实值贴进文档／日志）：

```bash
curl -N -H "Authorization: Bearer $BEARER" \
  'http://127.0.0.1:8787/api/v1/account/sync-notifications/stream?afterVersion=0'
```

先收到初始最新状态；同账号另一设备成功 POST 后可收到递增状态。关闭连接不会注销会话；断线可带**已完成实际同步**的位置再连，仍发送最新状态。默认浏览器 EventSource 不能随意设置 Authorization，禁止改用 URL token 或 Cookie 绕过；React／Flutter 须选能设置原 Bearer、增量消费并主动取消的流式客户端，实际客户端、Web 跨域／代理及重连策略另行验证，本步没有改客户端或新增客户端依赖。

契约／资源测试：`bun run --cwd apps/api test tests/sync-stream.test.ts tests/sync-stream-hub.test.ts`。真实专项只在明确、已迁移、空白的本机 SSE 专用库运行：

```bash
DATABASE_URL="$SYNC_STREAM_TEST_DATABASE_URL" DATABASE_SSL=false DATABASE_POOL_MAX=1 \
  BETTER_AUTH_SECRET=isolated-sync-stream-test-secret-at-least-32-characters \
  BETTER_AUTH_URL=http://127.0.0.1:8787 SMTP_FROM=invalid@example.test \
  bun --no-env-file run --cwd apps/api test tests/sync-stream.integration.test.ts
```

真实组要求业务池上限为 1，验证长流不长期占用其唯一连接；还检查起点无数据／失败触发器，每例关闭流／HTTP 子进程／专用资源并清理自己的记录。常规运行跳过真实组不计为通过。

## 验证结果（2026-11-28）

- 先行三项契约按未实现路由的 404／缺少实时 OpenAPI 路径失败；先补行为测试再实现。最终 34 项路由契约与 47 项资源／竞态测试全部通过：原 Bearer、规范位置／query 优先、原生 MIME／字段、固定错误、初始／重连状态、合并、主体／检查共享、2／16／256 配额、6／30 尝试、窗口恢复、心跳、周期补查、期限、等待取消、停止与迟到查询／唤醒、监听故障／关闭失败等。
- 48 项专用 PostgreSQL／真实 Better Auth／独立 Bun HTTP 全部通过：三角色本人、账号隔离／多设备共享、2^53 后精度、失效／未绑定／代登录、真实自然到期和十秒静默撤销、同设备重登／本人按设备退出／Pro 到期缩减、无关过期 OTP 与身份保留、LISTEN 后新快照／在途期满拒绝、提交后交付／延迟 COMMIT 回滚、伪造 NOTIFY、SQL 五秒等待期限／固定 503、监听／查询故障与重新连接。
- 两个独立 Bun 进程通过同一 PostgreSQL 接收提交后的信号；实际 HTTP 取消等待后释放一个 app 的两条专用连接，另一个长流仍工作，`app.stop(true)` 后无残留。业务池上限为 1，两个流仍共用一条 LISTEN 和一条短查询连接，数据库会话空闲且无长期事务。此为本机功能验证，不是低配并发容量或真实代理性能基准。
- **867 项常规＋774 项十六组真实库＝1641 项全部通过**。常规跳过的真实组在新建的十六个专用库逐组验证，无失败／跳过；本步 81／48 项已在总数内，不重复计数。
- workspace typecheck、lint、build、OpenAPI 生成／源码与产物全文一致性、SSE 仅 `text/event-stream` 和 Drizzle 无进一步 schema 差异通过。没有新增应用依赖／迁移、改写认证格式或编辑客户端；SSE 起点 211 个已有文件未删除，重启后 220 文件基线亦保留。
- 十六个新隔离库的业务测试记录、临时触发器／函数／约束、角色及连接均为空，十一份迁移和域名种子保留；HTTP 子进程全部关闭，本次 PostgreSQL 已停止。业务库未迁移、未部署、未真实发信／访问用户云端／创建收费资源；既有未提交工作保留，本步未提交或推送。

## 本模块进度

- [x] 持久最新版本 POST／GET 已完成，当步 1512 项回归通过。
- [x] 用户已独立授权本步 SSE 服务端实时通道，能力核对与最小行为契约已定义。
- [x] 本步服务端实现、81 项契约／资源测试、48 项本步真实库及 1641 项完整回归，类型／lint／构建、OpenAPI 全文一致性和无迁移差异检查。
- [x] 十六组专用库从头回归及数据库／HTTP 资源收尾，PostgreSQL 已停止。
- [ ] 实际客户端设备头／SSE／WebDAV 或 S3 上传拉取与完成位置接入、真实网络及代理验收；本步不代做。

本步交付后停止，等用户选择下一步；不因此推进内容模块、客户端、支付／其他权益或备份。
