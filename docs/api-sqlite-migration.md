# SQLite 迁移：全新库、事务队列、业务结构与注册

> 后续状态：2026-12-01 已获“直接全部迁移完成”授权，生产入口和其余 API 已统一切换 SQLite。本文保留前期分步选择与验证记录；当前运行方式与限制见 [全量迁移](api-sqlite-complete.md)。

## 当前状态（2026-12-01）

用户已确认从全新空 SQLite 开始。原 PostgreSQL 数据不搬迁、不删除；当前 API 仍运行在 PostgreSQL。第一阶段已建立本地 SQLite 认证基础库、官方迁移和共享 Better Auth 配置；第二小步已补齐有限事务队列、等待取消与失败连接恢复，当时 66 项 SQLite 专项通过。第三小步已补齐设备、会员、兑换码、赠点、审计及域名业务表与约束，累计 153 项 SQLite 专项通过；详见 [业务结构验证](api-sqlite-business-schema.md)。第四小步已完成注册申请／重发／确认及所需设备绑定、审计写入，累计 213 项 SQLite 专项通过，见 [注册迁移验证](api-sqlite-registration.md)。密码登录、其余业务服务与 SSE 尚未迁移；SQLite 注册组件尚未挂到生产入口，因此此时设置 SQLite 路径不会把现有 API 自动切换过去。

当前按单机单实例设计。`@libsql/client@0.18.0` 已加入 API 依赖并锁定版本，使用本地文件，不连接 Turso 云服务。下面保留前期评估结果，后文记录本步实施、验证与剩余限制。

## 代码检查结果

源码中 28 个文件直接引用 PostgreSQL schema／驱动或相关数据库类型，存在 24 处 `.for('update')`。迁移涉及以下实际行为：

| 部分 | 当前依赖 | SQLite 迁移需要验证 |
| --- | --- | --- |
| 表与约束 | pgTable、枚举、UUID、时间、bigint、RLS／角色撤权 | SQLite schema、外键、唯一性和检查约束；文件访问权限及服务端鉴权，不能照搬 PostgreSQL RLS |
| 原子操作 | 异步事务、行锁、事务级 advisory lock | 注册、兑换码单次核销、会员与审计共同提交；并发写入争用与失败回滚 |
| 邮件 | 部分发码事务内等待 SMTP | 等待期间占用写事务的影响；不能在迁移中擅自改变发送失败后的数据行为 |
| 同步通知 | pg_notify／LISTEN、专用连接池 | 提交后唤醒；单实例可评估进程内信号，多进程需另外验证数据库版本轮询或进程间通知；断线仍读取持久最新版本 |
| 查询 | timestamptz／uuid 转换、to_char、只读可重复读事务 | 时间顺序／微秒游标、当前权限复核、精确大整数及分页契约 |
| 测试与工具 | PostgreSQL 隔离库、迁移、SQL 失败注入、Node/Vitest | 隔离 SQLite 文件、故障／并发测试和 Bun＋Node 运行方式 |

SSE 接口、设备限额、会员方案、超管权限、审计只读和既有成功／错误格式继续作为迁移约束；不能把更换存储解释成取消功能。旧 PostgreSQL 数据与迁移文件尚未处理。

## 依赖与官方依据

检查了现有 Drizzle `0.45.2`、Better Auth `1.7.18`、Bun `1.4.4` 与 Node.js `24.22.1`。本步新增并精确锁定 `@libsql/client@0.18.0`，MIT 许可证，原生依赖由锁文件解析为 `libsql@0.5.29`。libSQL 是 SQLite 的分支；只使用本地文件。Drizzle／Better Auth／Elysia 的版本保持不变，没有引入 Elysia v1 插件。Bun 运行服务，Node 24／Vitest 跑测试；本步不改变 Flutter／React 的 HTTP 契约。

官方资料：

- Bun SQLite：`https://bun.com/docs/runtime/sqlite`，事务包装回调要求同步，异步函数在第一个 await 返回后不能保证后续语句同属事务。
- Drizzle libSQL：`https://orm.drizzle.team/docs/connect-turso`；另检查了项目安装版本的 `libsql/session.js` 与 `bun-sqlite/session.js`，前者等待异步回调后提交，后者调用同步包装。
- Better Auth Drizzle：`https://www.better-auth.com/docs/adapters/drizzle`，支持 SQLite provider；项目自身的权限、OTP 和事务组合仍须实际测试。
- SQLite WAL：`https://sqlite.org/wal.html`，读写可并行但同一时刻只有一个写入者，WAL 要求同主机共享内存，不能把数据库文件放在普通网络共享目录中实现多机共用。
- 候选驱动：`https://github.com/tursodatabase/libsql-client-ts/tree/main/packages/libsql-client`；版本和许可证同时核对 npm 注册表。

## 前期驱动评估结果（实施前）

1. 现有 `drizzle-orm/bun-sqlite`＋Bun 内存库：同步事务抛错正确回滚；把现有业务的异步回调原样套入后，await 之后事务已结束，后续抛错仍留下两条写入。因此不能仅将数据库驱动替换为 bun:sqlite 后沿用当前异步事务。
2. `@libsql/client@0.18.0`＋`drizzle-orm@0.45.2` 本地文件：Bun 与 Node 各 5 项检查通过，共 10 项，覆盖异步错误整笔回滚、成功提交、外键拒绝、超过 JS 安全整数的 bigint 精确读写、WAL 开启。
3. 测试使用临时目录／内存数据库，文件与连接在结束时清理，没有访问业务数据库、读取真实环境文件或发送邮件。未修改业务代码，未运行或宣称通过迁移后的完整业务测试。

以上是实施前的驱动可行性结果；本阶段随后完成下述认证事务验证。后来事务队列步骤已验证 SMTP 替身等待期间的排队，第四小步已接入项目注册；其余业务和 SSE 仍未迁移。没有建立 PostgreSQL／SQLite 的长期双后端维护层。

## 分步安排

1. **本步完成：**基础层与认证事务，SQLite schema／迁移、原会话／OTP 原子提交与失败回滚。
2. **事务队列小步完成：**单实例 FIFO、有限排队、取消、失败连接恢复与关闭。 [队列实现与验证](api-sqlite-transactions.md)
3. **业务结构小步完成：**域名、设备、会员、兑换码、赠点、审计与外键／索引。 [结构与验证](api-sqlite-business-schema.md)
4. **注册小步完成：**申请／重发／确认及所需设备绑定、审计写入；下一小步为密码登录与会话查询／退出。 [注册与验证](api-sqlite-registration.md)
5. 其余业务：账户／后台、会员／兑换事务和审计查询，分别验证权限与失败回滚。
6. 同步与查询：持久版本、SSE、时间／大整数／审计游标，并保持接口行为。
7. 完整回归及切换：以新空 SQLite 验证全部接口后再切换配置；不搬迁旧数据，清理旧代码不等于删除旧数据库。

每次只交付当前获准的小步骤。用户已确认：从全新空 SQLite 开始，原 PostgreSQL 数据保留。基础层与认证事务、事务队列、业务结构和注册组件已分别实现；后续按小步确认。

## 第一阶段实施契约（2026-12-01）

选择本地 `@libsql/client@0.18.0`＋现有 Drizzle 的异步事务。用途为本地 SQLite 文件访问，MIT 许可证，Bun／Node 基础验证已通过；不连接 Turso、远程副本或云端。官方认证 schema 使用与项目同版的 `auth@1.7.18` CLI 生成（旧 `@better-auth/cli` 已弃用），临时 CLI 配置使用内存库及共享认证选项；随后补三个角色、布尔值检查和非空主键约束。CLI 只安装在临时工具目录，没有引入运行时依赖。迁移由现有 Drizzle Kit 生成，元数据不手改。

- 只建立 User／Session／Account／Verification 四张认证表及其约束／索引；设备 ID 字段随官方认证 schema 保留，但设备关联与业务规则在下一阶段完成，当前不开放 SQLite HTTP 认证服务。
- 复用原认证选项与插件，抽取共同配置；现有 PostgreSQL 入口继续使用原设备 hook，公开路由及 OpenAPI 不变。SQLite 认证工厂要求调用方显式提供会话创建 hook，不内置放行公开无绑定会话的默认值。
- 本地客户端只接受现有普通文件的绝对路径；SQLite 初始化命令只创建不存在的新文件，拒绝覆盖，目录须预先存在。不从 DATABASE_URL 回退，不自动切换当前服务，运行时不自动迁移。
- 使用 WAL、外键、FULL 同步和单连接，避免连接初始化设置遗漏；长异步事务占用连接时，同一客户端另一个事务应明确拒绝，不能混入当前事务。锁等待为 1000ms。同一客户端在事务占用连接时返回 `TRANSACTION_ACTIVE`，不让事务外查询混入。生产并发策略仍待实现，本阶段不宣称可部署。
- 认证时间以 SQLite 毫秒整数映射 Date。驱动采用 number 模式以兼容 Drizzle Date 映射；超出安全整数须报错，后续同步版本需精确字符串投影，不能直接把 bigint 模式套在 Date 列上。
- 验证官方 OTP 建立已验证账号、setPassword 与会话在同一异步事务内提交；故障注入时账号／密码／会话／验证码同时恢复。原生注册关闭，邮件为替身或 server-only OTP，秘密不进入输出。这里验证的是认证基础能力，完整项目注册接口、设备和业务审计仍待迁移。
- 不新增公开 API，不修改 Flutter／管理后台，不访问或删除原 PostgreSQL 库。完成隔离 SQLite 测试、现有常规回归、类型／lint／构建和契约一致性检查后停下。

## 文件与调用关系

| 文件 | 作用 |
| --- | --- |
| `apps/api/src/db/sqlite/client.ts` | 显式打开普通本地文件，配置连接；导出数据库／事务类型，不创建业务账号 |
| `apps/api/src/db/sqlite/schema.ts` | 四表认证基线，加域名／设备／会员／兑换码／赠点／审计及项目约束 |
| `apps/api/src/db/sqlite/migrate.ts` | 独占创建新文件（0600），调用官方 migrator，检查外键；失败保留文件供检查 |
| `apps/api/drizzle.sqlite.config.ts`、`apps/api/drizzle-sqlite/` | 独立 SQLite 迁移与工具生成的 metadata；不修改 PostgreSQL 迁移 |
| `apps/api/src/auth/options.ts` | 两种存储暂时共用认证策略、插件和 OTP 设置，避免迁移期规则分叉 |
| `apps/api/src/auth/sqlite.ts` | 将 SQLite 数据库或当前事务交给官方 Drizzle adapter；必须显式提供会话创建 hook |
| `apps/api/scripts/init-sqlite.ts` | 显式初始化入口；失败退出码 1，输出不带文件路径或 SQL 参数 |

现有 HTTP 请求仍走 `app.ts → auth/config.ts → PostgreSQL`，原设备 hook 保留。SQLite 隔离测试走 `db.transaction → createSqliteAuth(tx, hook) → 官方 OTP 登录 → setPassword → 提交`；任意 await 之后抛错均回滚本事务。这里只证明底层能力，尚未把项目注册申请／确认、设备绑定和审计切到 SQLite。

## 显式运行

在 workspace 根目录执行，先自行选择并建立本机目录。路径必须是绝对路径，文件必须尚不存在：

```bash
SQLITE_DATABASE_PATH=/absolute/existing/directory/folinel.sqlite bun run --cwd apps/api db:sqlite:init
```

命令目前初始化四张认证表及六张业务表，预置三条禁用域名规则；没有默认账号，不会创建超级管理员、搬迁旧数据或切换 HTTP 服务。已有文件（即使为空）、符号链接和目录均拒绝初始化；运行时不建表、不迁移。若迁移失败会保留创建出的文件，检查后由开发者处理，命令不会自动覆盖重试。

修改 SQLite schema 后用以下命令生成后续迁移；现阶段初始化命令仅服务全新文件，已有 SQLite 文件的升级命令将在需要时单独补齐：

```bash
bun run --cwd apps/api db:sqlite:generate
bun run --cwd apps/api test tests/sqlite-foundation.test.ts tests/sqlite-auth.test.ts tests/sqlite-cli.test.ts tests/sqlite-business-schema.test.ts tests/sqlite-transactions.test.ts tests/sqlite-transactions-auth.test.ts
```

文件、WAL 与 SHM 已加入 Git 忽略。数据库放本机磁盘，目录和文件访问权限由部署账号管理，不把 SQLite 文件权限描述为 PostgreSQL RLS 的等价实现。

## 本步验证（2026-12-01）

- 37 项 SQLite 专项通过：18 项文件／事务／约束、15 项认证能力、4 项命令／Bun 子进程。所有测试自行创建并清理临时数据库，不读取实际环境文件、不连接原 PostgreSQL、不发送真实邮件。
- 验证 OTP 哈希、日期映射、三角色读取、邮箱验证／停用拒绝、密码哈希、Bearer 退出／过期；账号／密码／会话与验证码的提交／完整回滚、同码重试；外键级联、嵌套 savepoint、提交时失败回滚与连接释放。
- 完整常规套件 977 项通过（包括这 37 项）；812 项 PostgreSQL 真实库测试未启用，不能记作本轮通过，也不表示完整业务已经迁移。
- 类型检查、lint、构建通过；重新生成的 OpenAPI 与本步开始前逐字节一致，SQLite 迁移再次生成提示无 schema 差异。新增依赖未升级原锁文件中的既有包；临时测试文件和连接已清理。

## 驱动限制与队列补充

锁竞争实测发现：`@libsql/client@0.18.0`／`libsql@0.5.29` 在另一个连接占用写锁时，会在有限等待后返回 `SQLITE_BUSY`；原失败连接直接重试可能在 COMMIT 报 “SQL statements in progress”。关闭并重新打开、重新应用连接设置后可成功提交，本步已验证失败不留下部分写入。底层连接不自动重试，也不修改第三方驱动源码。第二小步新增 `store.ts`，串行调度事务、限制等待、丢弃失败连接并在下一项重开；已测试 SMTP 替身等待与失败不会重发。它不自动重放业务回调，不能解决跨进程写入冲突，业务须统一使用这个入口。 [契约、依赖与验证](api-sqlite-transactions.md)

业务表结构已在第三小步完成；第四小步注册申请／重发／确认及其设备／审计依赖也已完成。剩余包括：密码登录与会话查询／退出、其他账户与管理接口、兑换事务、精确 bigint／审计游标、SSE 替代 LISTEN、完整业务回归和切换。旧数据库保留；备份仍暂缓，不新增内容模块、支付或客户端改造。当前阶段交付后停止，下一小步由用户确认。
