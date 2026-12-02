# 超级管理员分页查询用户与邮箱精确匹配

> 下文记录 2026-11-25 的分页／精确查询步骤；2026-11-26 已完成管理员普通目标、全部组合筛选和只读详情。当前完整契约及 983 项回归见 [用户管理](api-user-management.md)，下文“仅超管／无详情／无更多筛选”及旧官方列表 API 接入记录不是当前实现。

## 已确认的目标与边界

用户选择先实现 `GET /api/admin/v1/users` 分页列表，并在 2026-11-25 确认扩展可选的邮箱精确匹配。仍只向当前超级管理员开放，不修改管理界面、不实现模糊搜索或单个用户详情。只返回 `id`、`email`、`role`、`emailVerified`、`banned`，附本页分页参数及符合本次条件的总数。

列表包含 `user`、`admin`、`super_admin`，包括当前操作者，以及停用／未验证账号。只读查看超级管理员是允许的；[任免接口](api-admin-revocation.md)继续禁止操作自己或任何超级管理员。普通管理员没有 `user:list` 权限，不能查询全体用户。

## 请求与响应

```http
GET /api/admin/v1/users?limit=20&offset=0
Authorization: Bearer <token>
```

无正文。`limit` 为 1–100 的整数，默认 20；`offset` 为 0–1,000,000 的整数，默认 0，用于跳过已读取的记录。越界、小数或无效数字返回 422。可选 `email` 只用于完整邮箱精确匹配，规则见[邮箱过滤扩展](#邮箱精确过滤扩展2026-11-25)。固定按数据库内部用户 ID 升序排序，不接受客户端指定排序、任意筛选／搜索字段或操作者。除 email／limit／offset 外的额外查询字段被忽略，不会转发给库，也不能扩大每页数量或改变权限。

成功返回 200，并设置 `Cache-Control: no-store`：

```json
{
  "data": {
    "users": [
      {
        "id": "<userId>",
        "email": "admin@example.com",
        "role": "super_admin",
        "emailVerified": true,
        "banned": false
      }
    ],
    "total": 1,
    "limit": 20,
    "offset": 0
  }
}
```

用户条目只有上述五个字段；不返回姓名、头像、停用理由、密码凭据、会话、token、时间字段或完整 Better Auth 用户对象。数据库的 `banned` 为空时按当前权限边界的语义返回 `false`，不会修改数据库值。

`total` 为当前快照中符合本次条件的全部用户数，不是本页条数；不传 email 时仍是全体用户数。邮箱未命中或超出最后一页时 `users` 为空数组，仍返回真实 `total`、请求的 `limit` 和 `offset`。客户端下一页使用 `offset + limit`。只保证同一响应内本页与总数来自同一数据库快照；分页之间插入／删除用户仍可能造成遗漏或重复，不提供跨页快照、游标、导出或深分页优化。

| HTTP 状态 | 行为 |
| --- | --- |
| 200 | 返回最小用户列表和分页信息；真实空列表仍是成功。 |
| 401 | `UNAUTHORIZED`，没有有效 Bearer 会话，或查询时凭据已失效；仅 Cookie 不够。 |
| 403 | `FORBIDDEN`，操作者不是当前超级管理员、已停用、来自代登录或没有 `user:list`／`management:access` 权限。 |
| 422 | `INVALID_REQUEST`，分页参数或邮箱格式无效；不回显原始参数。 |
| 500 | `INTERNAL_SERVER_ERROR`，数据库、库调用或返回结构异常；不能伪装成空列表，也不回显底层异常或用户资料。 |

只开放集合 GET；不开放集合 POST／DELETE、用户详情 GET 或原生 `/api/auth/admin/list-users`。查询不创建用户、不变更角色或停用状态，不增加成功审计；现有变更审计不受影响。

## 第三方能力核对（2026-11-25）

实施前检查 `apps/api/package.json`、`bun.lock`、官方文档及已安装源码：Better Auth/Admin 和 Drizzle adapter 1.7.18、Drizzle ORM 0.45.2、pg 8.23.1、Elysia 2.0.0-rc.3、`@elysia/openapi` 2.0.0-rc.1。沿用 MIT 的 Better Auth／Elysia 和 Apache-2.0 的 Drizzle，无新增依赖：

- 官方 Admin `listUsers` 支持用户分页、排序、总数、权威会话读取和自定义 `user:list`。只给 `super_admin` 增加该权限，不合并默认管理员的全部能力。
- 1.7.18 的 `listUsers` 在列表或总数查询失败时捕获异常并返回 `{ users: [], total: 0 }`，不带成功时的 `limit`；单凭空列表不能判断查询成功。项目始终传入大于零的 `limit`，必须核对返回 `limit` 与请求一致，并检查 offset、总数和条数。缺少成功元数据或数据结构不符返回通用 500，不能声称库原生正确透传查询错误。
- 库成功时把 `offset: 0` 省略，项目按已验证的请求值返回 0；不把缺少 `offset` 本身视为失败。更换库版本后必须重新核对这些契约及吞异常分支。
- 库的 TypeScript 返回类型没有声明成功时的 `limit`／`offset`，项目用属性存在检查和运行时比对处理，不用未经验证的类型断言假定分页成功。
- 库的权威会话中间层也会将读取异常转换为未登录。项目先直接读取事务会话；若列表 API 再返回 401，则再次直接核对会话，避免第二次数据库故障被当成普通凭据失效。
- 通过已有 `createTransactionAuth` 绑定本次 Drizzle 事务并禁用库日志。只读模式使用官方 `disableSessionRefresh` 和 `deferSessionRefresh` 配置，避免 GET 自动刷新或删除过期会话；仅影响本次查询实例，不改变初始化、任免或原生认证配置，不开放新的 POST 会话路由。
- Drizzle 使用 `REPEATABLE READ`、`READ ONLY` 事务保证单页及总数同一快照，不锁定目标用户行，不建立 repository／DI 容器。Elysia 原生整数 query schema 执行转换及边界校验，逐状态响应 schema 同步生成 OpenAPI。
- Node.js 24 用于开发测试，Bun 1.4.4 运行 API；React 和 Flutter 使用同一 GET、Bearer 和 JSON 契约。本步不安装客户端插件或修改客户端。

官方依据：[Admin／List Users](https://www.better-auth.com/docs/plugins/admin#list-users) · [Admin 自定义权限](https://www.better-auth.com/docs/plugins/admin#custom-permissions) · [Drizzle adapter](https://www.better-auth.com/docs/adapters/drizzle) · [会话只读配置](https://www.better-auth.com/docs/concepts/session-management#defer-session-refresh) · [Drizzle 事务](https://orm.drizzle.team/docs/transactions) · [Elysia 2 query 校验](https://next.elysiajs.com/essential/validation/#query)。行为以锁定版本源码及项目测试为准。

## 请求流程

1. 管理模块检查 Bearer、当前角色、停用／代登录状态及 `management:access`，路由另外检查 `user:list`。
2. `src/auth/admin-users.ts` 接收明确的操作者 ID、Bearer 头、分页参数和可选 email；邮箱先用现有 Zod 校验并规范化。开启只读快照，创建只读事务认证实例，直接重新验证会话主体、当前超级管理员角色、停用／代登录状态及权限。
3. 调用官方 `listUsers`，传入数字 `limit`／`offset`、固定 `id` 升序和 Bearer 头；有 email 时由服务端固定 filterField=email、filterOperator=eq、filterValue=规范化邮箱，不使用默认模糊搜索。不转发 Cookie 或其他客户端查询字段。
4. 核验成功元数据及邮箱结果范围，再显式提取五个允许返回的字段；提交只读事务后返回。库 401／403 在退出事务后映射为项目错误，未知错误保留通用 500。

已开始执行的只读快照不会被追溯取消；角色或停用变化提交后的新请求重新鉴权。查询结果不是以后执行任免的授权依据，任免仍在自己的事务中检查当前资格。

## 数据库与测试运行

复用已有 `0000`–`0004`，不新增表、索引、迁移或 Drizzle 元数据，不读取或修改业务库、真实环境文件及真实账号。

真实用户查询测试使用新增 `ADMIN_USER_TEST_DATABASE_URL`，必须与 `DATABASE_URL` 完全相同，主机为 `127.0.0.1`、库名以 `folinel_admin_user_test_` 开头，测试开始时用户和审计表为空。先在独立空库显式应用现有迁移，然后运行：

```bash
DATABASE_URL="$ADMIN_USER_TEST_DATABASE_URL" DATABASE_SSL=false \
  bun run --cwd apps/api test tests/admin-users.integration.test.ts
```

测试只清理经过安全校验的独立库，不能回退到开发／生产库。初始化、域名及任免测试继续各使用自己的变量和不同测试库。常规测试默认跳过真实库测试，测试不真实发信。

## 核心改动与使用方法

- `apps/api/src/auth/permissions.ts`：将官方 `user:list` 仅授予超级管理员，不改变普通管理员权限。
- `apps/api/src/auth/config.ts`：事务认证辅助函数增加可选的会话只读模式；用户查询传入 `readOnlySession`，初始化及任免默认行为不变。后续邮箱申请也在可写事务中复用该会话选项，列表的数据库只读要求仍由列表服务独立设置。
- `apps/api/src/auth/admin-users.ts`：只读快照内重新授权，调用官方列表／总数 API，核验成功元数据并投影五个字段；区分真实空页与库吞异常的结果。
- `apps/api/src/routes/admin/index.ts`：声明 GET、整数分页 schema、独立权限及逐状态响应，OpenAPI 在本地生成。
- `apps/api/tests/admin-users.test.ts`：当前 86 项常规行为测试，包含原分页 54 项及邮箱扩展 32 项；`apps/api/tests/admin-users.integration.test.ts`：当前 35 项真实 PostgreSQL 测试，包含原 17 项及邮箱扩展／回归 18 项，覆盖真实 SQL 故障、分页、状态变化、会话只读及快照一致性。

在 workspace 根目录执行 `bun run dev` 或重新加载 API，然后用超级管理员的 Bearer 凭据调用示例 GET。可从 `data.users[].id` 取得普通用户／管理员／超级管理员的内部 ID；分页取得的状态不是后续任免授权依据。查询超级管理员本身不再混用 PATCH：GET 列表允许查看，PATCH 操作自己或超级管理员仍返回 403。只新增下面的邮箱精确匹配，不开放单个用户详情，也不连接业务库代用户测试真实凭据。

## 原分页步骤验证结果（2026-11-25）

- 先添加用户查询测试，确认未实现的集合 GET 返回 404，而期望为 200，再实现功能。相关 140 项测试通过；Node.js 24.22.1 下完整常规测试 276 项通过，79 项独立数据库测试默认跳过。
- 四套新建的本机独立 PostgreSQL 18.7 数据库分别显式应用 `0000`–`0004`：用户查询 17 项、任免 40 项、初始化 7 项、域名／审计 15 项全部通过，与常规测试合计覆盖当前全部 355 项测试。
- 真实库验证默认 20／最多 100 条、105 个测试用户连续分页与总数、五字段白名单、三种角色和停用／未验证账号、只读会话不刷新／清理、HTTP 鉴权后状态变化，以及列表与总数之间并发插入仍保持单页快照一致。列表、总数及库会话中间层中的真实 SQL 异常均返回通用 500，修复后可重试。
- Bun 1.4.4 临时 HTTP 服务验证 200／401／403／404／422／500、连续分页、空页和五字段白名单。超级管理员可读自己及其他超级管理员 ID，普通用户／管理员仍为 403，自己任免仍为 403，原生列表入口仍为 404。临时故障注入将总数 SQL 改为实际失败查询，确认库吞异常不会伪装为空列表，修复后恢复 200；查询没有新增审计。
- workspace `typecheck`、`lint`、`build`、OpenAPI 生成及 `git diff --check` 通过。生成契约只有集合 GET、两个分页参数及五个用户字段，不公开用户详情或原生管理路径。Drizzle 生成检查无 schema 差异，没有新迁移或元数据。
- 复用上一步已核对的临时 PostgreSQL 工具，仅在 `/tmp/opencode/` 的集群中建立测试库，没有新增 workspace 依赖。没有修改管理界面源码、真实环境文件或业务库，也未发送邮件；业务库的迁移状态未在本步查询。
- 核对源码和固定错误没有新增敏感日志。四套测试库恢复为零用户／凭据／会话／验证码／审计、三条初始域名和五条迁移；HTTP 验证的临时驱动故障注入已恢复，自己启动的 HTTP 和 PostgreSQL 服务均已停止。

## 邮箱精确过滤扩展（2026-11-25）

### 本步契约与失败情况

```http
GET /api/admin/v1/users?email=alice%40example.com&limit=20&offset=0
Authorization: Bearer <token>
```

- 只扩展现有集合 GET，不另建搜索路由。不传 email 时保留原分页列表；传入 email 时必须是非空字符串，原始长度最多 254，去除首尾空白并转小写后用与注册一致的 Zod 邮箱校验。
- 非法邮箱、空值、纯空白或超长值返回固定 422，不调用列表查询，也不能回退成全量列表。查询参数解码交给 Elysia；重复同名字段沿用其最后一个值规则，不自写 URL 解析器。
- 完整邮箱匹配，合法邮箱中的 `_` 仅按字面值，不忽略 `+tag`；现有 Zod／Better Auth 邮箱规则不接受 `%`，此类输入返回 422，不将其作为 SQL 通配符。不支持姓名、模糊搜索、角色筛选或任意字段／操作符。现有邮箱写入已规范化；不扫描、合并或修改历史异常邮箱记录。
- total 是过滤后的总数，现有唯一约束下为 0 或 1。未命中返回 `200 { data: { users: [], total: 0, limit, offset } }`，不是 404；命中但 offset 大于零时用户数组仍可为空、total 保持 1。始终保留原四个分页字段和五个用户字段。
- 权限及 401／403／500 语义、只读快照、会话不刷新、原生入口白名单均不变。库结果超出邮箱范围或总数异常返回脱敏 500，不泄露其他用户。只读查询不增加审计或发信。
- Web 使用 URLSearchParams，Flutter 使用 Uri 的 queryParameters 构造查询，尤其含 `+` 或引号的合法邮箱不要直接拼接或重复编码；这些符号是邮箱内容，不是查询操作符。`%` 不在当前邮箱格式范围内，不为搜索扩大注册／登录的格式规则。测试和错误日志不打印真实凭据或用户资料。

### 本步第三方能力核对

实施前重新查阅官方 Admin 文档和锁定源码，沿用 Better Auth／Drizzle adapter 1.7.18、Elysia 2.0.0-rc.3、@elysia/openapi 2.0.0-rc.1、Drizzle ORM 0.45.2、pg 8.23.1 与 Zod 4.6.7。Bun 1.4.4 运行服务，Node.js 24.22.1 用于工具；MIT／Apache-2.0 的现有库用途不变，不新增依赖、表、索引或迁移。

- 官方 listUsers 的 searchOperator 只支持 contains／starts_with／ends_with，默认 contains；不能把默认搜索或不存在的 searchOperator=eq 当作精确查询。
- 复用官方 filterField=email、filterOperator=eq 和 filterValue，库将同一条件传给用户列表与 countTotalUsers；不手写通用筛选或先取全量再由客户端过滤。
- 当前 Drizzle adapter 将 eq 转成参数化的 Drizzle eq，复用现有 user.email 唯一索引；特殊邮箱字符不会进入 SQL 语句拼接。保留原 REPEATABLE READ／READ ONLY 和吞异常元数据检查，不宣称库已修复异常行为。
- Elysia 2 用可选字符串 query schema 限制原始长度，Zod 处理 trim／toLowerCase 和格式；没有手写邮箱正则，也不混用 v1 插件。React／Flutter 仍按 OpenAPI 使用同一 Bearer 接口，不修改客户端。

依据：[Admin 查询与过滤](https://www.better-auth.com/docs/plugins/admin#list-users) · [Drizzle 参数化过滤](https://orm.drizzle.team/docs/select#filters) · [Zod 邮箱校验](https://zod.dev/api#emails) · [Elysia query](https://next.elysiajs.com/essential/validation/#query)。以已安装源码、类型及项目测试为准；PostgreSQL skill 当前不可加载，未将其作为已执行的审查。

### 本步代码、运行与验证

先写成功／未命中／非法邮箱及契约测试，再实现过滤；核验规范化、过滤后 total、offset 空页、特殊字符字面匹配、参数不可绕过、三角色与停用状态、无写入／邮件、库异常、同页快照和返回范围。真实数据库仅使用显式本机 folinel_admin_user_test_ 隔离空库，不连接业务库。

- `apps/api/src/auth/admin-users.ts`：用现有 Zod 校验可选 email，非法值直接返回 invalid；只读事务内保留当前角色重查，再调用官方 email eq 过滤。校验返回邮箱及总数没有越界，仍只投影五字段。
- `apps/api/src/routes/admin/index.ts`：新增可选 email 字符串 schema 和服务参数、映射固定 422；参数、过滤后 total 的说明和逐状态响应同步生成 OpenAPI，不新增搜索端点。
- `apps/api/tests/admin-users.test.ts`、`apps/api/tests/admin-users.integration.test.ts`、`apps/api/tests/openapi.test.ts`：接口、真实 SQL／快照、权限和公开契约回归。
- `docs/remaining-work.md`：按“账号与用户管理”大模块列出已完成、剩余和待确认事项，区分已确认的后续平台接入与尚未授权的管理能力；不把模块规划当作整套后台的实施授权。

已应用 `0000`–`0004` 时无需新迁移，只需在 workspace 根目录重启 `bun run dev` 或重新加载 API，用超级管理员 Bearer 调用示例 GET。原列表和任免契约保持不变；客户端、真实 SMTP 和业务库未在本步操作。

### 邮箱扩展实际结果（2026-11-25）

- 实现前选定的 14 项常规／契约测试按预期失败，明确当前 email 被忽略、非法输入回退原列表、契约缺少邮箱字段；真实 PostgreSQL 的核心测试也先失败，再实现过滤。
- 用户查询常规 **86 项**、OpenAPI **7 项**及真实 PostgreSQL **35 项**均通过，相关合计 **128 项**。真实库覆盖同名单前缀／域名扩展排除、特殊字符参数、过滤后总数、未命中快照间并发插入、非法输入、禁用域名已有用户可查、当前角色重查、失败恢复和只读状态不变。
- Node.js 24.22.1 下完整常规测试 **456 项通过**，240 项真实库测试默认跳过；分别在七个明确隔离库运行用户查询 35、注册 55、初始化 7、域名 15、任免 40、邮箱申请 47、邮箱确认 41 项，**240 项全部通过**，合计覆盖当前 **696 项测试**。
- Bun 1.4.4 的本机临时 HTTP 服务验证精确匹配、原列表、未命中、过滤后分页，以及 422／401／403／404；全程不发布查询会话凭据，数据库状态保持不变，不真实发信。
- workspace typecheck、lint、build、OpenAPI 生成及 `git diff --check` 通过。生成文件与当前源码契约一致，只增加可选 email，不暴露原生字段／操作符或详情。Drizzle 官方再次生成报告无差异，全部迁移及元数据哈希不变。
- 只在新建的邮箱查询隔离空库显式应用已有五条迁移，没有修改 schema、索引、依赖、管理界面、真实环境文件或业务库，也未提交／推送。七套隔离库均清理为零业务记录、三条初始域名和五条迁移，故障约束已移除，测试 HTTP 进程和代理自行启动的 PostgreSQL 已停止。
- API 未新增敏感输出，临时 PostgreSQL 日志不输出失败行／语句参数，并核对未出现测试密码、OTP 哈希或会话响应头。真实 SMTP/TLS 与实际客户端接入仍需单独验证，不将自动化替身或本机 HTTP 验证当作上线验收。

本步完成后停止并等待用户确认；不顺带实现找回密码、停用／恢复、详情或平台登录。
