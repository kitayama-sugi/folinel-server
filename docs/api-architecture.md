# API 目录与领域边界

当前 API 使用 Bun、Elysia 2 RC、Better Auth、Drizzle 和本地 SQLite。所有业务数据库操作进入同一个有限事务队列；旧 PostgreSQL 源码／迁移和专用测试归档到 `docs/legacy/postgres/`，不参与当前运行时。 [全量迁移与验证](api-sqlite-complete.md)

## 当前目录

```text
apps/api/src/
├── app.ts                    # HTTP 路由组合与统一错误边界
├── index.ts                  # 检查数据库、启动 Bun、关闭资源
├── auth/                     # 认证、账户、后台用户／会话及设备规则
│   ├── options.ts            # Better Auth 共用配置和原生能力边界
│   ├── config.ts             # 事务认证实例、原生白名单与密码登录
│   ├── registration-workflow.ts # OTP、密码、会话与审计注册流程
│   ├── sqlite-registration.ts   # 注册流程所需 SQLite 操作
│   ├── device-policy.ts      # 设备秘密和免费／Pro／Lifetime 额度
│   ├── login-devices.ts      # SQLite 设备关联、到期清理及审计
│   └── management-policy.ts  # 当前 Bearer、角色与目标归属核验
├── routes/
│   ├── system/               # 健康检查
│   ├── auth-registration/    # 申请／重发／确认注册
│   ├── auth-password-reset/  # 找回密码申请／确认
│   ├── account/              # 本人密码、邮箱、会话、设备等入口
│   ├── admin/                # 管理 HTTP 入口，复用领域服务
│   ├── memberships/          # Pro／Pro+ 独立期限与权益
│   ├── ai-points/            # 月度额度、字数计费及内部预留／结算
│   ├── redemption-codes/     # 超管码管理与本人核销
│   ├── audit/                # 超管只读筛选及游标分页
│   ├── library/              # 数据写入、字段版本、变更索引、快照与详情
│   ├── library-folders/      # 文件夹读写入口，复用内容库事务
│   └── sync-notifications/   # 持久版本、比较查询和 SSE
├── db/sqlite/
│   ├── schema.ts             # 当前全部表、关系和约束
│   ├── client.ts             # 已存在文件、WAL／外键／驱动设置
│   ├── store.ts              # 有限队列、失败连接恢复及关闭
│   ├── runtime.ts            # 服务共用实例与事务入口
│   └── migrate.ts            # 显式初始化与启动版本检查
├── libs/error-model.ts       # 共用 HTTP 错误 schema
└── plugins/                  # 文档、设备检查、管理鉴权及错误响应
```

`model.ts` 保存 HTTP 校验 schema；数据库表在 `db/sqlite/schema.ts`。服务接收明确参数，不传整个 Elysia context。简单入口保持单文件，不预建空目录、通用仓储或 DI 容器。复杂查询在实际需要时拆分。

## 数据库和生命周期

`index.ts` 先检查 `SQLITE_DATABASE_PATH`、官方迁移记录与结构，再开始监听；退出时停止 HTTP／SSE 并等待数据库事务结束。运行中不建表或迁移。开发者用 `db:init` 初始化不存在的新文件，schema 变更由 Drizzle 工具生成到 `drizzle-sqlite/`，不手改元数据。

`runtime.ts` 只公开事务方法，不向业务暴露可长期缓存的连接。`store.ts` 共用一条可恢复的写连接，默认最多等待 32 项、排队期限 5 秒，等待取消不会提前释放正在执行的事务。事务失败不重放业务回调；下个请求重新打开失败连接。SMTP 等待仍在事务内，保证重发失败恢复旧码，但会阻塞后续写请求。当前支持单机单实例。

SQLite 写事务替代 PostgreSQL 行锁与 advisory lock。服务仍在事务内核验原 Bearer、当前账号、角色、目标归属及结果，不能把队列当作权限检查。未来只读优化需要单独验证快照和事务边界；当前列表／SSE 短查询也共用队列。

## 认证与账户

`options.ts` 定义 Better Auth 的密码、OTP、Bearer、Admin 权限和 hooks。`config.ts` 的静态实例使用官方 `drizzle.mock` 元数据，仅供 OpenAPI 和静态权限判断；实际登录、会话查询／退出和业务认证均使用绑定当前事务的实例。

原生白名单仅开放密码登录、会话查询和退出。注册通过项目接口组合官方 server-only OTP 和 setPassword：

```text
申请注册 → 进入队列 → 检查账号／域名 → 生成哈希 OTP → 等待 SMTP → 提交
确认注册 → 进入队列 → 验证 OTP → 创建／验证账号及绑定设备
         → 保存本次密码 → 核验会话及设备 → 写审计 → 提交 → 返回凭据
```

改密码、找回密码、邮箱变更、后台任免／停用及会话撤销继续复用官方认证 API／adapter，密码、OTP、会话清理和成功审计在同一事务中。设备秘密不能单独认证，原 Bearer 及当前数据库状态决定身份。三角色无设备规则豁免。

## 会员、兑换码与审计

会员 Pro／Max 分别叠加固定天数，Lifetime 永久且可共存；角色独立于会员。兑换码原文仅生成时返回，库内只存哈希／末四位。核销、会员期限、一次赠点和审计原子提交；同码本人重试幂等，不开放人工改会员／点数或代核销。

审计只追加，HTTP 只有超管只读查询。时间以规范 UTC 六位小数文本保存，默认时钟为毫秒；参数化时间／UUID 游标保持精度，不通过 Date 截断已有微秒。关键词查询按权限过滤后分批进行 Unicode 字面包含比较，保证名称大小写与分页总数一致。

## 同步版本与 SSE

```text
手机 POST /library/mutations → SQLite 事务保存内容、递增账号版本、记录变更与操作回执
                           → 提交后在进程内唤醒同账号订阅者
电脑收到 SSE 或重新连接 → 从本地已应用版本读取 /library/changes → 获取详情、更新本地库和游标
```

账号最新版本用规范十进制 TEXT 存储，以 BigInt 精确递增至 9223372036854775807。变更索引使用固定 19 位的内部排序键，以便按版本分页。`stream-hub.ts` 管理持续鉴权、信号合并、限流、租约及连接清理。新设备通过版本固定的快照获取索引，单实例服务在重连时发出 SQLite 中的最新版本。已有通知 POST 仍可独立唤醒订阅者。[内容库读写契约](api-library.md)

## 契约和验证

OpenAPI 在本地生成到 `docs/api/openapi.json`，请求处理不读取 TypeScript 源文件。统一错误响应不包含 SQL、路径、秘密或内部异常。默认 `bun run test` 包含隔离 SQLite 文件、官方认证和 HTTP／SSE 测试；Bun 子进程使用 SMTP 替身，测试不回退业务库。客户端、真实 SMTP／反向代理验收及未确认的新功能另行安排。
