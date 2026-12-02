# 首个超级管理员初始化

在 workspace 根目录运行 `bun run admin:init`。命令读取 `apps/api/.env`，要求 stdin 和 stdout 都是交互式终端，且不接受参数。密码仅通过两次掩码输入收集，不从命令行或环境变量读取。

## 行为和边界

1. 展示目标 SQLite 文件路径，操作者确认后继续；不展示认证或 SMTP 配置。
2. 检查数据库中是否已有 `super_admin`。存在则拒绝，不能用 `--force` 绕过。
3. 输入邮箱及两次密码。邮箱规范化为小写，密码长度与当前注册规则一致，为 8–128 个字符。
4. 操作者确认邮箱归自己控制后，在 SQLite 写事务中再次检查并创建新的 `super_admin`。邮箱按受控初始化流程标记为已验证，不发送邮件，不创建登录会话。

邮箱已被任何账号使用时拒绝，不提升已有账号的角色，也不覆盖其密码。新账号仍须遵守数据库中的注册域名限制。已有普通用户或管理员不妨碍初始化。

SQLite 写事务内重新检查首个超级管理员和邮箱归属；同进程初始化通过共享队列串行执行，跨进程由 SQLite 写锁保护，竞争失败不会重放回调。用户资料、密码凭据和角色同事务写入；任一写入失败整体回滚。不能阻止持有数据库文件写权限的人直接改表，仍不允许公开删除或降级最后一位超管。

取消确认时退出码为 0，Ctrl+C 取消输入时为 130，拒绝或执行失败时为 1。失败只显示固定中文提示，不输出底层异常、密码、哈希、凭据或数据库 URL。网络中断导致提交结果不确定时，重新执行：已经创建的超级管理员会阻止再次创建。

## 依赖复用

2026-11-24 核对现有 Better Auth/Admin 1.7.18、Drizzle ORM 0.45.2、pg 8.x、Bun 1.4.4 和 Node.js 24。官方 `create-admin` 使用 `auth.api.createUser`，支持手动确认邮箱并使用 Better Auth 的密码哈希和数据库 hooks，但其 `--force`/`--yes` 不满足本项目的首个账号和并发限制。复用同一 `createUser` API，并将 Drizzle adapter 绑定到本次事务，补充最小业务检查。 [Better Auth CLI](https://www.better-auth.com/docs/concepts/cli#create-admin) · [Admin](https://www.better-auth.com/docs/plugins/admin#create-user)

2026-11-25 的管理员任命步骤将事务认证实例提取为 `apps/api/src/auth/config.ts` 中的 `createTransactionAuth`，供初始化和角色设置实际复用。仍绑定调用方已开启的 Drizzle 事务并禁用库日志，初始化检查、密码处理、创建行为及公开路由边界不变；未新增命令参数或后台提权入口。

后续[分页用户列表](api-admin-users.md)为该辅助函数增加仅查询时使用的只读选项，初始化不传此选项，仍使用原有读写模式。只读会话配置不会影响受控账号创建，首个超级管理员也可以从已授权的用户列表查看自己的 ID。

新增直接依赖 `@clack/prompts` 1.9.0（MIT，Node.js >=20.12），只用于终端交互、掩码密码和取消处理；新增 `zod` 4.6.7（MIT，已由 Better Auth 使用），校验输入，不重复实现邮箱校验。 [Clack](https://github.com/bombshell-dev/clack/tree/main/packages/prompts) · [Zod](https://zod.dev/api)

本步复用当前认证表，不新增迁移，不新增 HTTP 接口。React/Flutter 仍通过现有密码登录接口取得 Bearer 凭据，然后调用 `/api/admin/v1/me`。不实现账号恢复、管理员任免、后台页面或审计归档。

## 运行前

确保 `apps/api/.env` 的 `SQLITE_DATABASE_PATH` 指向预期本地库，已显式执行 `bun run --cwd apps/api db:init` 创建全新文件，并配置 `BETTER_AUTH_SECRET` 和 `BETTER_AUTH_URL`。命令检查结构版本，不自动初始化或迁移。 [当前数据库运行方式](api-sqlite-complete.md)

```bash
bun run admin:init
```

成功后启动 API，用刚设置的邮箱和密码调用 `POST /api/auth/sign-in/email`，再用响应头 `set-auth-token` 查询 `GET /api/admin/v1/me`。不要将密码或返回的凭据贴入日志或聊天。

## PostgreSQL 时期验证记录（历史）

类型检查、lint 和 43 项测试通过，其中 7 项在独立 PostgreSQL 18.7 数据库执行，覆盖成功登录、已有账号、重复初始化、禁用域名、并发竞争和写入失败回滚。真实伪终端验证了根目录命令、掩码密码输入和重复执行；没有创建真实管理账号或发送邮件。

默认 `bun run test` 不连接数据库，会跳过这 7 项数据库测试。运行 `apps/api/tests/admin-bootstrap.integration.test.ts` 前须显式将 `ADMIN_BOOTSTRAP_TEST_DATABASE_URL` 和 `DATABASE_URL` 指向同一个本机、空用户表、已应用当前迁移的独立测试库；库名必须以 `folinel_bootstrap_test_` 开头。测试会清理该独立库中的测试用户，不接受开发库或远程库。


当前 SQLite 初始化由终端交互契约测试及真实 SQLite 并发初始化测试验证，随默认 `bun run test` 自动执行，不再依赖 `ADMIN_BOOTSTRAP_TEST_DATABASE_URL`。历史测试归档在 `docs/legacy/postgres/`；没有创建真实管理账号或发送邮件。
