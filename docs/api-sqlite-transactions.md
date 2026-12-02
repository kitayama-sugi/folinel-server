# SQLite 写事务排队与连接恢复

> 后续已完成全量 SQLite 接入，当前生产入口与初始化方式见 [全量迁移](api-sqlite-complete.md)。下文保留本阶段的范围和测试记录。

## 本步范围与契约（2026-12-01）

这是全新 SQLite 迁移的第二小步。第一步已完成四表认证基础；本步只提供单个服务实例共用的事务入口，不切换现有 PostgreSQL HTTP API，不迁移设备、会员、审计或 SSE，不修改客户端、表结构或旧数据库。

调用方为一个 SQLite 文件创建并共享一个 `openSqliteStore`。它只开放 `transaction(callback, { signal? })` 与 `close()`，不暴露长期保存的原始连接。读写都经同一入口执行；现阶段不增加只读连接池。事务回调接收真实 Drizzle transaction，Better Auth 必须绑定该 transaction；内部子事务使用 `tx.transaction` 的 savepoint，不递归调用 store。

- 单次运行一个事务，等待项按 FIFO 进入。默认最多等待 32 项（不含正在执行项），默认排队期限 5000ms；可在建实例时配置有限整数（等待项 1–1024，排队期限 1–60000ms）。满队列立即失败，不建立额外等待列表。
- 期限只计算排队时间。到期、调用方在排队期间取消、或实例关闭时，尚未执行的工作必须移出队列且永不执行。取消原因不从客户端原样传播。
- 回调开始前撤销排队计时和取消监听；已进入执行阶段的请求不因取消／等待超时而提前释放槽位。必须等待所有已 await 的操作及提交／回滚结束，才能开始下一项。调用方不能保留 transaction 在回调结束后使用，也不能遗留未 await 的数据库工作。
- 不设置 `Promise.race` 执行超时，不自动重试回调。SMTP 等外部副作用不能因为重放而重复；现有 SMTP 自带连接／响应超时，迁移时保留。若回调永久挂起，关闭会等待它，不伪称事务结束；本步未实现可中断的长任务。
- 事务失败后关闭并丢弃该连接，下一项开始前重新打开原文件并应用 WAL／外键／FULL／锁等待设置；包括业务抛错、SQL 失败、BEGIN／COMMIT／ROLLBACK 失败。当前失败仍返回错误，绝不自动把未确认提交改为成功。重新打开失败时不执行回调；后续显式请求可再次尝试。关闭失败则实例停止接受事务，避免泄漏连接继续写入。
- 关闭时立即拒绝新请求、取消所有排队项，等待执行中的事务完全结束，再关闭连接。多次 close 共用同一收尾操作。回调内调用当前 store 的 transaction／close 立即拒绝，防止等自己的死锁。
- 文件路径、SQL 参数和驱动错误不进入本层日志或错误；数据库错误映射为固定的 `SqliteStoreError`。业务回调自身的预期异常保留，交给已有业务边界；本层不创建 HTTP 状态映射。

| 内部错误码 | 含义 |
| --- | --- |
| `SQLITE_QUEUE_FULL` | 等待数量已满，回调未执行 |
| `SQLITE_WAIT_TIMEOUT` | 排队超过期限，回调未执行 |
| `SQLITE_CANCELLED` | 排队期间取消，回调未执行 |
| `SQLITE_CLOSED` | 实例正在关闭或已关闭 |
| `SQLITE_REENTRANT` | 同一事务内部递归调用 store，需使用传入的 tx |
| `SQLITE_UNAVAILABLE` | 打开／恢复／关闭连接失败 |
| `SQLITE_TRANSACTION_FAILED` | 数据库事务失败；不暴露原 SQL、参数和驱动 cause |

## 第三方能力核对

2026-12-01 核对现有依赖：Drizzle `0.45.2`、`@libsql/client@0.18.0`、`libsql@0.5.29`、Better Auth `1.7.18`。现有传递依赖 `promise-limit`／旧 `p-limit` 不提供本步所需的排队取消和完整生命周期。另检查 `async-mutex@0.5.0`，其排队取消粒度不如任务队列直接。选用 `p-queue@10.0.0`，MIT、无运行时依赖、要求 Node >=22；现有 Node `24.22.1` 符合，Bun `1.4.4` 通过实际子进程验证后交付。使用 ESM，版本精确锁定，不升级 Elysia 或引入另一套 HTTP 框架。

官方资料及发布包源码：

- `https://github.com/sindresorhus/p-queue`：`concurrency: 1`、FIFO、等待任务 AbortSignal 移除、`onIdle`；发布包 `dist/index.js`／`options.d.ts` 已核对。
- `https://github.com/DirtyHairy/async-mutex`：互斥／取消 API 比较。
- `https://orm.drizzle.team/docs/transactions`，以及已安装 `drizzle-orm/libsql/session.js`：等待异步回调、提交失败回滚、嵌套 savepoint。
- `https://github.com/tursodatabase/libsql-client-ts`，以及已安装 `@libsql/client/lib-esm/sqlite3.js`：本地连接池、事务结束释放、单连接争用与关闭。

库的 task timeout／执行中 abort 会释放并发槽位，不能直接用于数据库事务。项目只补有限排队、等待期间的定时取消、连接恢复及关闭语义；真正的调度、移除和等待空闲交给 p-queue。Flutter／React 尚无接口变化，不增加客户端依赖。

## 验证要求与边界

使用逐测试隔离 SQLite 文件，先测成功 FIFO、等待满额／到期／取消、运行中取消仍串行、SMTP 替身等待、业务／SQL／提交失败、外部写锁与后续请求恢复、重开失败、关闭和重入，再验证 Better Auth 同事务及 Bun 实际运行。测试不发邮件、不加载真实环境配置、不触碰 PostgreSQL。还需常规全量回归、类型／lint／构建、OpenAPI 全文一致性和无 schema 差异检查。

这只是进程内单实例调度，不能视作跨进程／跨服务器锁或持久任务队列。外部程序仍可能占用 SQLite 写锁，本次失败通过固定错误报告，调用方后续请求才恢复。公开接口的重试文案／状态码以及 SSE 读路径在迁移对应业务时再定义。

## 实现与调用流程

`apps/api/src/db/sqlite/store.ts` 使用 p-queue 执行 FIFO，负责等待上限、等待取消、固定错误与连接生命周期。`client.ts` 仍是底层打开函数，供迁移／隔离测试使用；后续业务只能共享 store，并将收到的 tx 传给 Better Auth。

```ts
const store = await openSqliteStore(absolutePath);
const value = await store.transaction(async (tx) => {
  // 所有查询及认证调用都绑定 tx，并 await 完成。
  return tx.select().from(user);
}, { signal: request.signal });
await store.close();
```

执行顺序：检查容量／关闭状态 → 进入 FIFO → 检查等待期限并解除等待取消监听 → 打开或复用连接 → 执行真实 Drizzle 事务 → 等待 COMMIT／ROLLBACK → 失败时丢弃连接 → 放行下一项。关闭时先取消等待项，再等待正在执行的任务，不把外部请求断开视为事务已结束。

内部 `AsyncLocalStorage` 只用于识别本实例的递归调用，不保存用户身份或业务状态。真实 tx 的嵌套 savepoint 仍受支持。连接打开失败仍只尝试原来的本地文件，不创建库、不切回 PostgreSQL。

## 本步验证（2026-12-01）

- 新增 29 项：24 项队列／故障／关闭，4 项认证／SMTP 替身，1 项 Bun 子进程；连同第一步，共 66 项 SQLite 专项通过。
- 覆盖 FIFO、等待满额／超时／取消后的容量释放、事件循环阻塞后的期限复核、执行中取消不释放事务、并发修改不丢更新、重入拒绝及嵌套 savepoint。
- 真实隔离 SQLite 验证 BEGIN 外部写锁失败、延迟外键引起的 COMMIT 失败、提前回滚后再次 ROLLBACK 的失败、恢复连接配置；连接 close 抛错以测试替身注入，实例拒绝继续写入并可显式收尾。
- Better Auth 验证同码并发确认只有一次成功；失败后的排队重试不留下多余账号／密码／会话；SMTP 替身等待保持事务独占，失败回滚验证码轮换且不会自动重发。
- 全量常规回归 **1006 项通过**，812 项 PostgreSQL 真实库测试未启用；类型检查、lint、构建通过。OpenAPI 重新生成后与本步开始前逐字节一致，Drizzle 提示无 schema 差异，SQLite 迁移文件及 metadata 原样保留。新增依赖仅 p-queue，既有依赖版本未升级。
- 测试不读取真实环境文件、发邮件或访问旧 PostgreSQL。临时文件及连接已清理；关闭时释放本实例用于重入判断的异步上下文。

## 模块进度

SQLite 基础层已具备全新文件初始化、四表认证、受限事务队列、失败连接恢复与关闭行为。当前 HTTP 服务依然使用 PostgreSQL，没有新增公开接口、表或迁移。后续独立授权的业务表与约束已完成，见 [SQLite 业务结构](api-sqlite-business-schema.md)。下一小步接入注册和密码登录；完整设备策略、管理接口、兑换事务、审计精确游标、同步版本和 SSE 仍需分别迁移与回归。备份继续暂缓，不搬迁或删除旧库。
