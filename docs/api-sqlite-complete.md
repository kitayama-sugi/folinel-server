# SQLite 全量迁移（2026-12-01）

用户已授权连续完成剩余迁移，不再逐模块停等。使用全新本地 SQLite，保留旧 PostgreSQL 数据；不改客户端、不新增业务或云资源。公开路径、请求／响应、权限和既有会员／设备规则保持。

## 依赖与实施方案

复用现有 Better Auth／官方 Drizzle adapter 1.7.18、Drizzle 0.45.2、@libsql/client 0.18.0、Elysia 2.0.0-rc.3、p-queue 10、Nodemailer 10.3.1；Bun 1.4.4 运行 HTTP，Node 24 运行 Vitest。不新增数据库框架或维护双后端兼容层。

官方依据：Better Auth Drizzle adapter 文档及安装版本的 SQLite provider／事务实现；Drizzle libSQL 异步事务、SQLite schema／customType 与官方 drizzle.mock；SQLite WAL／单写者和整数边界。文档地址为 https://www.better-auth.com/docs/adapters/drizzle 、https://orm.drizzle.team/docs/connect-turso 、https://orm.drizzle.team/docs/column-types/sqlite 、https://sqlite.org/wal.html 。核对日期为 2026-12-01：Better Auth／SQLite 官方页取得成功，Drizzle 在线页本次返回 HTTP 错误，按已安装官方源码与类型核对，并用本地 HTTP／数据库测试验证。Elysia v2 沿用现有路由／SSE API，不混用 v1 插件。

所有业务数据库访问共用 store 的有限事务队列；SQLite 写事务取代 PostgreSQL 行锁／advisory lock，失败不重放业务回调。Better Auth 的实际认证／写入均接收事务；静态权限与 OpenAPI 使用官方 drizzle.mock 元数据实例，不开放此实例的认证 handler。

同步版本使用规范十进制文本保存 bigint，业务在写事务中用 BigInt 精确递增，范围仍为 1 到 9223372036854775807；不把整数经不安全的 JS number 中转。SSE 改为单进程提交后发布的内存信号，继续从数据库读取权威版本，保留重连补拉、持续鉴权、资源上限与清理。只支持单实例，不以 SQLite 文件共享支持多进程通知。

审计保持六位小数 UTC 文本排序和游标，过滤时间先规范化；SQL 参数化，未知错误统一脱敏。初始化仍是显式创建不存在的新文件，运行时验证迁移状态而不自动建表／迁移。旧 PostgreSQL 迁移与专用测试归档，运行时和当前依赖移除 pg。

## 完成范围与核心文件

- 认证／账户：`auth/config.ts`、各账户服务和现有注册组件统一 SQLite；覆盖密码登录、会话查询／退出、注册、改密码、找回密码、更换邮箱、设备及本人会话管理。
- 后台／会员：用户详情／筛选、任免、停用／恢复、域名、后台会话、会员、兑换码和赠点保留原权限与同事务审计。
- 同步／审计：官方生成 `drizzle-sqlite/0003_mysterious_arclight.sql` 增加精确版本表；`sync-notifications/service.ts` 提交后发布，`stream-runtime.ts` 使用进程内订阅；审计六位时间过滤／游标改为 SQLite 文本查询。
- 生命周期：`db/sqlite/runtime.ts` 共享队列和显式关闭；`migrate.ts` 启动只检查迁移 hash／时间、表存在性及外键，缺失／不完整文件拒绝启动；`index.ts` 处理启动失败和 SIGINT／SIGTERM 清理。
- 工具：`db:generate`、`db:init` 和交互 `admin:init` 全部指向 SQLite。直接依赖移除 pg／@types/pg；现有其余版本不变。旧 PostgreSQL schema／迁移／专用测试和架构说明完整归档，不搬迁或删除数据库本身。

## 实际验证（2026-12-01）

- **38 个测试文件、1208 项测试全部通过，零跳过。** 默认 `bun run test` 自动使用临时 SQLite 文件，无需 PostgreSQL 服务或额外测试库环境变量。
- 其中 SQLite 专项累计 **288 项**：此前 213 项，加上全模块真实 HTTP／事务集成 **68 项**、启动版本检查 **5 项**和 Bun 完整 HTTP／启动拒绝 **2 项**。其余为既有接口、权限、OTP、SMTP、SSE 资源等契约回归。
- 全模块覆盖三角色登录、设备超限／到期／退出、本人和后台会话、密码／邮箱、找回密码五次耗尽、后台目标限制、会员共存／叠加／买断幂等、兑换竞争、审计微秒游标、Unicode 及跨批次筛选、并发邮箱确认、bigint 极值、SSE 持续鉴权与提交后通知。
- 16 类关键写入注入审计失败并验证整笔回滚及原请求可重试；密码、邮箱、重置、兑换和角色另注入延迟外键 COMMIT 失败。同步 COMMIT 失败不发信号、不递增版本。
- Bun 真实网络 HTTP 完成注册、密码登录、账户查询、持久版本、SSE 和退出；本地新空库启动 `/health` 成功，SIGTERM 正常关闭。没有真实发信、客户端改动或部署操作。
- 类型检查、lint、构建通过；OpenAPI 仅三处数据库／时间描述更新，路径、请求、状态码和响应 schema 不变；再次生成迁移没有 schema 差异。
- PostgreSQL 专用测试已作为历史归档，不计入本轮通过数；数据库独有的 RLS／LISTEN／连接池测试不伪装为 SQLite 测试。当前回归数量与旧 PostgreSQL 全量套件不能直接相加或比较覆盖率。
- 密码哈希与 Bun 冷启动在并发回归中需要 CPU 时间；Vitest 最多 4 个 worker，单测期限 15 秒，两个完整子进程测试期限 30 秒，子进程仍有 15 秒强制截止。

## 本地文件与运行

本轮已显式初始化 `apps/api/data/folinel.sqlite`（权限 0600），仅有三条初始禁用域名规则，用户／密码／会话／会员／兑换码／审计／同步状态均为空。`apps/api/.env` 只追加 `SQLITE_DATABASE_PATH` 指向该文件，其余配置完整保留；现存 PostgreSQL 配置值不再被当前 API 读取。数据库及 WAL／SHM 文件由 `.gitignore` 排除，不进入源码。

当前机器已经初始化，直接在 workspace 根目录运行：

```bash
bun run admin:init  # 可选：按终端提示创建首个超管，不发送邮件
bun run dev
```

新机器首次运行时，配置 `apps/api/.env` 的 `SQLITE_DATABASE_PATH`、Better Auth 和 SMTP，先创建文件父目录，再执行：

```bash
bun install --frozen-lockfile
bun run --cwd apps/api db:init  # 仅限不存在的新文件，重复执行会拒绝覆盖
bun run admin:init
bun run dev
```

验证命令：`bun run typecheck`、`bun run lint`、`bun run test`、`bun run api:generate`、`bun run build`。不要把 PostgreSQL DATABASE_URL 改成 SQLite URI；当前配置只使用单独的本地绝对路径。

## 边界与剩余事项

全部现有服务端功能已迁入 SQLite。后续是实际 SMTP、反向代理 SSE 和客户端验收，以及按真实负载评估单写事务／队列；不能把本地测试宣称为生产压测。当前只支持单机单实例，数据库文件不放网络共享目录，不接远程 Turso。备份仍按既定决定暂缓，内容、支付、AI 扣点、新权益或客户端云端同步实现均未随迁移扩张。


SQLite 内置 lower 只覆盖 ASCII；为保留名称关键词的 Unicode 大小写与字面包含语义，后台关键词查询在同一事务内按 ID 每批 256 条扫描已获授权的候选记录，用 JavaScript Unicode 小写比较，仅保留当前页和计数。角色／状态／日期等条件仍先在数据库执行；不把通配符或 SQL 片段交给客户端。此处是原生库的实际缺口，不新增全文搜索依赖。
