# SQLite：认证依赖的业务表与约束

> 后续已完成全量 SQLite 接入，当前生产入口与初始化方式见 [全量迁移](api-sqlite-complete.md)。下文保留本阶段的范围和测试记录。

## 本步边界（2026-12-01）

在已有四张认证表和事务队列上，补齐邮箱域名规则、设备、会员、兑换码、一次赠点与审计的数据结构。这是注册／登录迁移前的存储准备，不挂载 SQLite HTTP 接口，不迁移 PostgreSQL 数据，不实现新权益、内容、支付或客户端功能。同步通知表与 SSE 留待独立步骤。

现有请求仍进入 PostgreSQL。新的显式初始化流程是：独占创建新文件 → 官方 migrator 应用认证基线及本步迁移 → 检查外键 → 关闭。只有三条默认禁用邮箱域名配置，没有账号、设备、会员、兑换码或审计记录。已有文件仍拒绝初始化，运行时不建表；本步没有增加已有 SQLite 文件的升级命令。

## 依赖与官方能力核对

复用已锁定的 Drizzle ORM 0.45.2、drizzle-kit 0.31.10、@libsql/client 0.18.0（本地 libsql 0.5.29）、Better Auth 1.7.18；Node 24.22.1／Bun 1.4.4，不新增依赖。2026-12-01 检查项目安装的 SQLite column／constraint builder、libSQL migrator 及驱动源码；实际 SQLite 引擎报告 3.45.1。Drizzle 生成表／约束／索引与迁移，种子使用官方 custom migration，UUID 由标准 node:crypto.randomUUID 产生。

官方依据（网络受限时以锁定版本源码和隔离测试复核）：

- SQLite CREATE TABLE：`https://www.sqlite.org/lang_createtable.html`，外键／唯一／CHECK，以及 CHECK 结果为 NULL 时不会拒绝行。
- SQLite 日期函数：`https://www.sqlite.org/lang_datefunc.html`，日期规范化和 strftime。
- Drizzle SQLite 字段：`https://orm.drizzle.team/docs/column-types/sqlite`，timestamp_ms 与运行时 $defaultFn。
- Drizzle 自定义迁移：`https://orm.drizzle.team/docs/kit-custom-migrations`，generate --custom。
- 已安装 `drizzle-orm/libsql/migrator.js` 和 `@libsql/client/lib-esm/sqlite3.js`：官方迁移批次在事务外关闭外键，再事务应用，最后恢复外键；应用后仍须 foreign_key_check。

## 数据行为

| 数据 | SQLite 映射及约束 |
| --- | --- |
| 禁用邮箱域名 | 非空主键；仅首次迁移插入 outlook.com、hotmail.com、live.com。子域名匹配及管理员配置行为仍由后续服务迁移保留。 |
| 设备 | UUID 文本、归属用户、唯一小写 SHA-256 哈希；登记／最近登录时间为整数毫秒，最近登录不早于登记。用户删除级联设备。 |
| 会话 | deviceId 仍可空；非空时通过复合外键保证设备属于同一用户，设备删除级联所属会话；增加用户／设备／到期时间索引。公开登录强制绑定由后续 hook 实现。 |
| 会员 | 用户与方案联合主键，Pro／Max／Lifetime 独立共存；前两者要求到期时间，Lifetime 要求空；更新不早于创建。用户外键 RESTRICT。 |
| 兑换码 | 唯一小写哈希、四位大写十六进制尾号、批次 UUID；限时方案 1–3650 天、Lifetime 1–1000000 赠点；停用／核销字段完整且互斥，相关用户 RESTRICT。 |
| 一次赠点 | 用户唯一、来源码唯一，1–1000000 整数点；不是通用钱包，不新增消费逻辑。 |
| 审计 | 操作者 RESTRICT；创建时间存固定 27 字符 UTC 文本 YYYY-MM-DDTHH:mm:ss.ffffffZ，保持六位小数精度及按时间／ID 排序的索引。 |

UUID 使用规范小写文本（不限制版本位），Drizzle 的运行时默认调用 randomUUID；直接执行 SQL 必须提供 ID。必需文本主键显式 NOT NULL。哈希／UUID 检查排除非文本值与零字符；哈希及尾号同时验证文本长度与字节长度，避免 GLOB 在零字符处截断而放行异常值；计数要求存储类型为 integer，避免 SQLite 宽松类型接纳小数。业务毫秒时间要求 integer 且位于 JavaScript Date 可表示范围 ±8640000000000000，选填字段显式允许 NULL；不直接套用 PostgreSQL 的正则和 isfinite。

审计时间校验日期、闰年、时分秒及六位小数，支持 0001–9999 年。数据库默认时钟只提供毫秒，格式补零到六位；不宣称时钟获得微秒精度。显式写入的六位小数原样保存、比较不先转换成 Date。后续审计服务迁移须把查询条件规范化到相同 UTC 文本，并保持现有游标契约。

SQLite 没有 PostgreSQL RLS／表角色撤权；本步不伪造等价机制，不增加审计不可变触发器。数据库文件权限、服务端授权与后续审计只读 API 共同约束访问，不能宣称防篡改或 WORM。

## 迁移文件与运行方法

- `0000_soft_sheva_callister.sql` 及原始 snapshot 保持原样。
- `0001_low_wilson_fisk.sql` 由官方 generate 生成，创建六张业务表，复制全部原 session 字段后重建复合外键与索引。
- `0002_seed_blocked_email_domains.sql` 由官方 generate --custom 创建，再填写种子 SQL；metadata 未手改。
- SQLite 索引使用 Drizzle 支持的 SQL `desc` 表达式，实际验证索引方向；不复用 PostgreSQL column.desc()。

在 workspace 根目录运行（父目录须已存在，文件须全新）：

```bash
SQLITE_DATABASE_PATH=/absolute/existing/directory/folinel.sqlite bun run --cwd apps/api db:sqlite:init
```

该命令建立十张应用表及迁移记录表，成功后退出；HTTP 请求仍使用 PostgreSQL。升级保留测试只在隔离文件验证原四表基线及未绑定会话，不代表已有 SQLite 文件可以跳过检查直接升级。

## 本步验证（2026-12-01）与剩余事项

使用逐测试临时文件覆盖成功写入、直接 SQL 非法值、归属外键、删除策略、状态完整性、唯一性、微秒排序、整笔回滚及认证基线升级保留。官方生成迁移后检查重建 session 的复制语句与 foreign_key_check；重复 migrator 不重新覆盖已调整的域名配置。Bun／Node 与现有 SQLite 认证事务套件共同回归。

后续独立的 [注册迁移步骤](api-sqlite-registration.md) 已完成申请／确认及所需设备 hook、审计写入；仍需密码登录与会话查询／退出、其他账户／管理／会员接口、审计查询、同步版本／SSE、完整业务回归及最终切换。当前接口和 OpenAPI 不变；旧 PostgreSQL 保留，不能仅设置 SQLite 路径即上线。


实际验证结果：

- 新增 87 项测试：86 项业务结构／迁移约束，1 项 Bun 子进程；累计 **153 项 SQLite 专项通过**。
- Node／Bun 验证官方认证 adapter 与新增业务表同事务：await 后失败时用户、密码、会话、验证码、设备、会员与审计一并回滚；这里只是存储组合测试，未实现项目注册 HTTP 流程。
- 设备归属／级联、会员方案／到期、码停用／核销形状、整数／UUID／哈希／零字符、赠点唯一性、审计六位精度／日期／索引方向与基线认证数据保留通过。
- **1093 项常规测试通过，812 项 PostgreSQL 真实库测试未启用**；类型检查、lint、构建通过，OpenAPI 逐字节不变，重复生成提示无 schema 差异。
- 全程使用自行创建的临时 SQLite 文件；连接及临时文件在测试结束清理。旧 PostgreSQL schema／迁移、认证基线、锁文件和依赖版本保持原样；没有业务库操作、真实发信或云资源操作。
