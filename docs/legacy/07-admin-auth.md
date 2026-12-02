# 第七步：管理后台登录与权限

> 历史双角色实现，不代表新的 `super_admin`／`admin`／`user` 权限已经实现。当前状态见 [README](../../README.md)。

日期：2026-11-11。状态：实现与隔离验证完成。

## 行为与边界

- 管理员与普通用户共用内部 user ID、邮箱密码和 Better Auth 会话。普通注册的角色为 `user`，不能提交角色或邮箱验证状态。
- 首个管理员由有服务器访问权的维护者运行 `pnpm admin:init` 初始化，交互输入邮箱与密码。只创建新账号，角色固定为 `admin`，邮箱由维护者确认并标记已验证；仍检查禁用域名。已有账号不会被覆盖或自动提升权限。
- 初始化使用 PostgreSQL 事务与锁：已有管理员时拒绝再次初始化；并发运行只能成功一次；账号、密码凭据写入失败整体回滚。不自动迁移，不建立登录会话，不发邮件。
- 后台只有登录页、受保护的账户首页和退出。刷新恢复 Cookie 会话；普通用户显示无权限并可退出切换账号；网络错误提供重试。浏览器不保存 token 到 localStorage。
- `/api/admin/v1` 整个命名空间执行后端鉴权：有效且邮箱已验证的会话、当前数据库角色的后台访问权限、未处于有效封禁、非模拟登录会话。权限撤回在下一次请求生效。
- 本步不提供域名管理、用户管理或网页授予管理员权限。

## 接口

| 接口 | 成功响应 | 失败 |
| --- | --- | --- |
| `POST /api/auth/sign-in/email` | Better Auth 原生登录响应及 HttpOnly Cookie | 沿用邮箱密码、来源、IP/邮箱限流 |
| `GET /api/auth/get-session` | 原生会话或 `null` | 沿用认证契约 |
| `GET /api/admin/v1/me` | `{ data: { id, email, name, emailVerified: true, role: "admin" } }` | 401 `UNAUTHENTICATED`；403 `ADMIN_REQUIRED`；429 `RATE_LIMITED`；500 `INTERNAL_ERROR` |
| `POST /api/auth/sign-out` | `{ success: true }`；当前会话失效 | Cookie POST 必须带可信 Origin |

管理接口使用项目错误格式 `{ error: { code, message } }`，响应 `Cache-Control: no-store`。客户端以管理接口的成功响应作为进入后台的依据。原生 `/api/auth/admin/*` 路由仍不在 HTTP 白名单内，不能从网页调用插件的创建用户、改角色或模拟登录能力。

## 第三方能力核对

2026-11-11 核对现有依赖、官方文档和已安装源码：

- **Better Auth / Drizzle adapter 1.7.18（MIT）**：复用官方 Admin、Access Control 插件与 React 客户端；兼容 Node 24 / ESM / Express 5 / Drizzle / PostgreSQL，React 19 + Vite 使用同源 `/api/auth`。Flutter 继续用原有 Bearer 契约，无需接入管理功能。前端新增同版本 `better-auth` 直接依赖。
- **实际缺口**：Admin 插件提供角色和权限计算，但不自动保护项目的 Express 路由；项目统一中间件读取真实会话，并调用库的 `userHasPermission` 检查 `adminPanel.access`。插件创建会话时检查封禁；已有会话进入项目管理接口时仍补查有效封禁。
- 官方 **`auth create-admin` 1.7.18** 已核对：复用的底层是 server-only `createUser`。CLI 会直接输出部分底层异常，允许重复初始化，`createUser` 的用户/凭据写入没有包住整个项目初始化事务，且只校验密码上限。因此本项目用最小命令接入同一官方 API，补充固定安全错误、8–128 字符校验、首次初始化及事务规则，不自行生成或哈希密码。
- **`@inquirer/input` 5.2.0 / `@inquirer/password` 5.3.0（MIT）**：只引入两个交互提示组件处理终端输入和隐藏密码；要求 Node 24.15+（本次运行 24.22.1）。命令不接收密码参数，也不读取持久化管理员密码配置，生产镜像可直接运行源码入口。
- **shadcn 4.23.0 / 现有 Radix 组件（MIT）**：继续使用当前 `radix-nova` 风格，通过 CLI 生成 Input、Label。两字段表单使用浏览器原生校验；认证请求、会话刷新和跨标签通知交给 Better Auth。项目只补管理接口请求及取消过时请求的处理。
- 认证字段用 `pnpm auth:schema` 生成；迁移用 `pnpm db:generate` 生成并审查，不手改 Drizzle 元数据。
- 验证工具复用 **embedded-postgres 18.6.0-beta.19（MIT，二进制 Apache-2.0）**，仅安装到临时工具目录；显式注入独立 `TEST_DATABASE_URL`，测试结束停止数据库并清理测试数据，不作为项目依赖。

官方依据：

- https://www.better-auth.com/docs/plugins/admin
- https://www.better-auth.com/docs/concepts/client
- https://www.better-auth.com/docs/integrations/express
- https://www.better-auth.com/docs/adapters/drizzle
- https://github.com/SBoudrias/Inquirer.js/tree/main/packages/input
- https://github.com/SBoudrias/Inquirer.js/tree/main/packages/password
- https://ui.shadcn.com/docs/components/radix/input

## 运行

1. 使用 Node.js 24.15+，执行 `pnpm install`。
2. 配好数据库与 `AUTH_*`，运行 `pnpm db:migrate`。新迁移只增加插件字段：用户角色、封禁信息及会话的模拟登录来源；现有账号保持普通用户权限，原有会话与密码保留。
3. 在交互终端运行 `pnpm admin:init`，输入新管理员邮箱、密码并再次确认密码。默认读取 `apps/api/config/.env.development`；密码不会回显。此命令不需要 SMTP 配置。
4. 运行 `pnpm dev`，打开 **http://localhost:5173/** 登录。页面需有正常运行的 API；SMTP 仍按 API 启动要求配置。

生产环境使用 `pnpm db:migrate:production`、`pnpm admin:init:production`。Docker 部署先完成迁移，再在 `deploy/` 运行：

```bash
docker compose run --rm api node src/modules/admin/init.ts
```

生产页面和 API 保持同源，`AUTH_BASE_URL` 与 `AUTH_TRUSTED_ORIGINS` 配置为实际 HTTPS 来源。初始化不是启动钩子；重新部署不会修改管理员或密码。

## 验证

认证与管理员集成测试仅使用显式 `TEST_DATABASE_URL` 指向的独立 PostgreSQL。验证首次/重复/并发初始化、写入回滚、普通注册不能提权、管理员登录与会话恢复、Cookie/Bearer 权限、过期/退出/撤权/封禁及原生管理路由白名单。

```bash
pnpm test:auth
pnpm api:generate
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @folinel/admin build
```

2026-11-11 验证结果：

- `pnpm typecheck`、`pnpm lint`、OpenAPI 生成及管理后台生产构建通过。
- 完整测试 **53 项通过，0 跳过**，包含 9 项新增管理员测试；SMTP 使用替身。
- 在临时数据库应用仓库已有迁移、写入旧用户/密码/会话，再应用新迁移：旧密码仍能登录、会话记录保留、旧用户没有管理权限；重复迁移通过。
- 伪终端执行实际 `init.ts`，验证双次密码输入、密码不回显，以及生成的管理员能登录并调用管理接口。
- 浏览器使用独立临时数据库完成错误密码、管理员登录、刷新恢复、双标签页退出、普通用户拒绝访问、切换账号和管理接口网络中断后的重试验证。JavaScript 无法读取 HttpOnly 会话 Cookie，localStorage/sessionStorage 不保存会话凭据。

开发/生产环境按上面的运行步骤显式迁移并初始化管理员。
