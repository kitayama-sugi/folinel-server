# 普通业务数据库连接池故障与超时保护

## 本步目标与边界

2026-11-28 用户授权先修复普通业务连接池。沿用 `pg`／Drizzle，处理空闲连接故障、等待连接和单条 SQL 的期限；保持原事务、鉴权、发信及 HTTP 契约。不新增依赖、数据库表、迁移、接口或客户端改动，不自动重试写事务，不推进 CI、索引或通用日志模块。

## 第三方能力核对

2026-11-28 核对项目实际安装的 pg 8.23.1／pg-pool 3.14.0（MIT）、Drizzle ORM 0.45.2（Apache-2.0）、Bun 1.4.4、Node.js 24.22.1 和隔离 PostgreSQL 18.7。项目依赖版本保持不变。

- pg 官方连接池已负责移除故障空闲连接；缺口是项目没有监听 `error`。只加固定脱敏提示，不输出事件携带的 Error／client，不注册全局异常吞噬器。
- `connectionTimeoutMillis` 同时约束新连接建立及池满后的等待，复用驱动排队和超时移除逻辑。
- `statement_timeout` 在连接建立时传给 PostgreSQL，由服务端取消超时语句；事务内失败继续交给 Drizzle 回滚。不用 `Promise.race` 或客户端 `query_timeout` 冒充服务端取消，也不自动重放可能已执行的写入。
- 普通事务可能显式等待 SMTP，因此本步不增加 `idle_in_transaction_session_timeout` 或整个事务的时限。单条 SQL 超时不计算 SQL 之间的邮件等待时间。SSE 专用连接池继续保留独立配置。
- 打开驱动 TCP keepalive；它不等价于 HTTP 总耗时上限，也不保证立即发现网络黑洞。
- Flutter／React 的请求、响应、错误码和重试约定保持现状，无需接入新字段。

依据：[pg 官方连接池文档源文件](https://github.com/brianc/node-postgres/blob/master/docs/pages/apis/pool.mdx)、[pg 官方 Client 配置](https://node-postgres.com/apis/client)、[PostgreSQL 18 超时说明](https://www.postgresql.org/docs/18/runtime-config-client.html)。node-postgres 网站本轮返回 HTTP 错误，连接池说明改读维护者仓库原文，并核对实际安装的 `pg-pool/index.js`、`pg/lib/client.js` 与 `connection-parameters.js`；不将在线最新源码当作已安装版本。

## 配置与行为

| 配置 | 默认值 | 允许范围 | 作用 |
| --- | --- | --- | --- |
| `DATABASE_POOL_MAX` | 5 | 1–100 的整数 | 普通业务池最大连接数，保持原规则 |
| `DATABASE_CONNECTION_TIMEOUT_MS` | 5000 | 1–60000 的整数 | 建立／等待数据库连接的毫秒数 |
| `DATABASE_STATEMENT_TIMEOUT_MS` | 15000 | 1–120000 的整数 | PostgreSQL 单条 SQL 的毫秒数 |

非法值在创建池前抛固定中文配置错误，不回显值、URL 或密码。连接串不要重复指定这些参数；pg 仍遵循其连接串配置优先规则。迁移 CLI 不继承业务池的语句超时，不自动迁移或改变数据库全局参数。

普通请求 → 等待业务池连接 → PostgreSQL 执行 SQL → 成功返回／事务提交。连接获取或 SQL 超时沿既有错误边界返回 `{ error: { code: "INTERNAL_SERVER_ERROR", message: "服务暂时不可用，请稍后重试。" } }`（500、no-store），不暴露驱动错误。不新增 503 或客户端自动重试语义。

应用只输出固定提示；PostgreSQL 自身的错误日志由部署配置控制，应避免记录 SQL／参数，应用脱敏不等于数据库日志已脱敏。隔离验证集群明确关闭错误语句和参数记录。

空闲连接故障 → pg 移除连接 → 项目仅输出固定的 `[DATABASE_POOL_IDLE_ERROR]` 中文提示 → 后续请求可重新建立连接。数据库仍不可用时，请求继续按获取连接期限失败；不承诺业务写入自动重试。

本步不改变发码事务等待 SMTP 的原行为，也不解决大量慢邮件占用连接的问题；有限的连接等待只避免排队无期限持续。业务池配置不覆盖外部数据库管理者设置的其它时限。代理的整体请求时限、优雅停机和进一步负载治理仍待独立安排。

## 验证方式

- 常规测试：默认／自定义期限、非法配置脱敏、空闲错误不逃逸且无凭据日志、无 PostgreSQL 握手的连接超时及资源关闭。
- 显式隔离库：池满等待超时且连接恢复、服务端 SQL 取消、事务回滚和同连接复用、事务中外部等待不被单条 SQL 时限误杀、真实空闲连接终止和重连、HTTP 超时固定 500。
- 只接受 `DATABASE_POOL_TEST_DATABASE_URL` 与 `DATABASE_URL` 相同、127.0.0.1 且名称匹配 `folinel_pool_test_` 的专用空库。测试创建的探针表结束后删除；不访问业务库。
- 实际 Bun HTTP 另验证空闲连接终止／重连、SQL 超时固定 500 和后续 `/health` 仍正常。

常规专项：

```bash
bun run --cwd apps/api test tests/postgres-pool.test.ts
```

真实专项需要先准备独立空库，再显式提供相同测试 URL（不读取业务库作为回退）：

```bash
DATABASE_POOL_TEST_DATABASE_URL="${DATABASE_POOL_TEST_DATABASE_URL:?请先配置独立测试库}" \
DATABASE_URL="$DATABASE_POOL_TEST_DATABASE_URL" DATABASE_SSL=false \
DATABASE_POOL_MAX=1 DATABASE_CONNECTION_TIMEOUT_MS=200 DATABASE_STATEMENT_TIMEOUT_MS=200 \
bun --no-env-file run --cwd apps/api test tests/postgres-pool.integration.test.ts
```

此组故意使用 200ms 来验证失败路径，其余业务回归使用默认 5000／15000ms，不能把专项期限混用到其它测试组。

## 验证结果（2026-11-28）

- 修复前新增的两个核心回归用例均失败，分别复现缺少期限与空闲错误逃逸；修复后 20 项常规专项通过。
- 9 项本步 PostgreSQL 专项通过，包含锁等待写入取消后不会迟到提交、事务回滚和池恢复；Bun 1.4.4 实际 HTTP 验证通过。
- workspace 类型检查、lint、build 通过；OpenAPI 生成后与本步起点逐字节一致，没有 HTTP 契约变化。
- 完整常规测试 887 项通过；另用十六个新建隔离库显式迁移并运行原有 774 项真实库测试，全通过、无跳过。加本步 9 项专用空库测试，共 1670 项通过。单次普通 `bun run test` 仍按原约定跳过没有 URL 的真实库组，本轮已在各专用库逐组补齐，不把跳过计为通过。
- 十七个隔离库收尾核验通过：十六个业务回归库仅保留十一份原迁移及域名种子；专用连接池空库的探针表已删除；测试记录、临时触发器／函数／约束、测试角色及其它客户端连接均已清理。本轮临时 PostgreSQL 已停止。
- 没有新增应用依赖、schema、迁移或 HTTP 契约变化；真实环境文件、业务库、客户端及部署没有操作，SMTP 均使用替身。

## 所属大模块

部署与运行可靠性。本步只完成普通连接池保护；真实库 CI、通用结构化日志、邮箱索引和鉴权性能评估仍待逐项授权。业务库迁移、部署和真实 SMTP／代理验收没有代做。
