# 管理后台与本地联调

## 当前使用方式（2026-12-03）

管理网页只在本机运行，服务器仅部署 API。当前无须在服务器构建或托管管理网页，也无须给管理页面配置公网域名。

在本机仓库根目录运行 `bun run dev:admin`，浏览器打开 `http://127.0.0.1:5173`。默认代理到本机 `8787`；若运行了 `bun run dev:demo`，看到的是独立演示数据。

管理服务器真实数据时，在本机创建 `apps/admin/.env.local`，填写服务器实际 API 地址（下面的域名仅为示例）：

```dotenv
ADMIN_API_TARGET=https://api.example.com
```

该地址须与服务器 `BETTER_AUTH_URL` 的来源一致。保存后重启 `bun run dev:admin`，仍从本机 `5173` 打开页面，使用服务器已创建的管理员账号登录。该本地文件只配置 API 地址，不填写服务器的认证密钥、SMTP 配置或数据库路径，也不提交 Git。

下文关于公网静态托管的说明为可选历史方案，不属于当前部署范围。

## 本轮范围（2026-12-03）

将现有 React / Vite / shadcn/ui 管理端接入已完成的 API。普通管理员访问用户列表、普通用户详情、会员只读和会话管理；超级管理员另有管理员任免、兑换码、邮箱域名规则和审计只读查询。前端权限提示以 `/api/admin/v1/me` 的实时角色为准，服务端继续逐请求鉴权。无新业务接口或数据库迁移。

认证流程：Better Auth 密码登录 → 保存成功响应的原始 Bearer → GET 管理身份 → 加载管理页面。Bearer 存于当前标签页的 sessionStorage；设备凭据按规范邮箱分别保存于 localStorage，重登通过 `X-Device-Token` 复用，退出只清除会话，不删除安装关联。浏览器存储不是硬件安全存储，部署需 HTTPS 并保持同源。业务请求显式携带 Bearer，不依赖 Cookie。401 清除当前身份和缓存；403 重新检查当前角色，隐藏失效权限和旧页面数据。

用户列表支持关键词、精确邮箱、角色、邮箱验证、停用状态、注册日期和分页。详情显示 Free／Pro、设备额度及 Pro 到期时间；停用、恢复、任免与撤销会话均需在对话框确认。自己和超管没有后台会话／状态／任免操作。普通管理员不发起超管专用请求。

兑换码只支持 Pro 天数，可按状态、批次筛选，支持生成和停用。原文仅生成成功时展示，保留在当前弹窗内存，明确提醒保存；不写浏览器存储、URL 或日志。生成不自动重试，网络失败提示先核对列表，避免重复造码。审计采用服务端游标，筛选变更后重置翻页，保留原始六位 UTC 时间供查看。

所有读操作显示加载、错误、重试和空结果；提交禁用重复点击，成功后更新相关查询。搜索由表单提交触发。使用侧栏与表格，在窄屏切为横向导航与可滚动表格；浅／深色、键盘焦点、带名称的表单和可访问对话框同时实现。

## 依赖核对

2026-12-03 检查现有 React 19.3.1、Vite 8、Better Auth 1.7.18、Radix UI 1.8.1、Tailwind 4、Lucide 和 shadcn 组件。继续使用 Better Auth 官方客户端执行密码登录／退出；业务 API 的 Bearer 请求和设备响应头只写必要接入逻辑，不重写认证。Radix Dialog 提供焦点管理、Esc 与屏幕阅读器支持。

新增 `@tanstack/react-query` 5：管理请求缓存、请求取消、身份隔离及写入后失效；使用 React 客户端能力，不依赖 Elysia 插件或服务端运行时。新增 `@playwright/test` 作为开发依赖，使用隔离 SQLite + 真实 Bun HTTP + Vite 代理验证浏览器流程。上述库采用 MIT / Apache-2.0 等宽松许可证，以安装版本的 package.json 为准。Elysia 2 RC / Bun / SQLite 服务端保持原有实现；Free／Pro 调整后的会员接口只返回单一 Pro 状态，不再包含赠点，Flutter 接入需采用当前 OpenAPI。

官方依据：Better Auth Bearer 文档、TanStack Query React 安装与 QueryClient 文档、Radix Dialog 文档、Vite server.proxy 文档。浏览器页面不直接导入 API 服务端代码。具体锁定版本与验证结果见下文。

## 开发演示（无需已有数据）

两个终端分别运行：

```bash
bun run dev:demo
bun run dev:admin
```

管理页面使用 `127.0.0.1:5173`，演示 API 使用 `127.0.0.1:8787`。演示服务每次创建独立临时 SQLite，生成 25 个账号：`owner@example.test` 是超管，`manager@example.test` 是管理员，`reader@example.test` 是 Free；member01–06 是有效 Pro，member07–10 是到期 Pro（按 Free 处理），其余为 Free，member22 为停用账号。全部使用 `.test` 邮箱，不接触真实 SMTP；发送验证码会失败，不虚报成功。

随机密码仅写入启动输出所指向的本机 `credentials.json`（0600），终端只显示文件路径；用 owner 的密码登录。正常停止会清理本次库和凭据，下次运行重新生成。不要把凭据文件复制到仓库。已有业务库和 `.env` 不受影响。端口占用时启动失败，不会接管现有服务。

此数据用于功能联调。它不代表 3000 用户性能测试；容量验证需另行按数据量、正文大小、在线连接和并发写入分布压测。

## 运行

根目录执行 `bun install --frozen-lockfile`。API 当前默认监听 `127.0.0.1:8787`；`bun run dev:admin` 启动 `http://127.0.0.1:5173`，代理 `/api` 到 API。Vite 仅监听本机，端口占用直接失败。需要其他目标时将 `apps/admin/.env.example` 复制为 `.env.local` 修改 `ADMIN_API_TARGET`，与目标 API 的 `BETTER_AUTH_URL` 来源一致；不使用暴露给浏览器的 `VITE_*` 凭据。

开发代理只将 Origin 与自身 Host 一致的请求映射到 API 来源，其他 Origin 保留给服务端拒绝。生产构建 `bun run build` 输出 `apps/admin/dist`，生产需同源静态托管并转发 `/api`；Vite 开发代理不参与生产。登录请求省略 Cookie，管理请求使用 Bearer，认证由原有服务端入口处理。

已有库必须先停 API，再由操作者显式运行 `bun run --cwd apps/api db:migrate`。首个超管通过 `bun run admin:init` 在终端交互输入邮箱和两次掩码密码，不在代码、网页或聊天里创建默认密码。准备好后在两个终端分别执行：

```bash
bun run dev:api
bun run dev:admin
```

2026-12-03 本地检查时 `apps/api/data/folinel.sqlite` 有 4 条迁移、0 个账号，尚缺内容库的 `0004`／`0005`。本轮未升级业务库或创建真实账号；API 启动结构校验会拒绝这个旧库。网页联调使用另外创建的临时 SQLite。

## 浏览器验证

```bash
# 首次安装测试浏览器
bunx --cwd apps/admin playwright install chromium
# 真实 HTTP / Vite / SQLite 浏览器测试
bun run --cwd apps/admin test:e2e
```

也可通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定本机 Chrome 可执行文件。本次使用本机 `/opt/google/chrome/chrome`。测试独占 `8891` 和 `5175`，不复用已运行服务。测试服务在系统临时目录创建全新 SQLite，随机生成临时密码及认证密钥，凭据文件权限 0600；结束关闭服务并清理临时库／凭据。测试不调用注册或 SMTP；无生产账号、业务库和真实邮件操作。浏览器 trace、video 和自动失败截图关闭，避免记录密码或兑换码原文；仅主动保存无秘密值的桌面与窄屏界面截图到忽略目录 `apps/admin/test-results/`。

新增版本锁定为 TanStack React Query 5.108.4（MIT）与 Playwright Test 1.65.2（Apache-2.0）。TanStack Query 处理查询取消、缓存和失效；写操作明确不自动重试。Radix 复用现有依赖，弹窗使用自身焦点容器并在关闭后恢复触发元素焦点。无 API 运行时依赖或迁移变更。

## 文件与请求流程

- `apps/admin/src/lib/credentials.ts`、`auth-client.ts`、`api.ts`：设备关联、Bearer 会话和统一错误；不打印响应或凭据。
- `apps/admin/src/components/admin-session.tsx`：实时管理身份、30 秒复核、角色隔离导航及缓存；401 退出，403 重查角色。
- `users-page.tsx`、`codes-page.tsx`、`domains-page.tsx`、`audit-page.tsx`：四个页面按已发布契约发起请求，用户详情并行加载会员和获准会话。
- `admin-ui.tsx`：确认框、分页、加载／空／错误反馈；状态变更成功后使相关查询失效并重新读取。
- `apps/admin/tests/admin.spec.ts` 与 `apps/api/tests/fixtures/admin-browser-server.ts`：隔离真实 HTTP 浏览器行为测试。

已完成已授权管理能力的网页接入；手机号／微信、支付、AI 扣点、内容后台管理仍不属于本轮。实际部署、真实超管初始化和生产网络验收待操作者安排。

## 验证结果（2026-12-03）

- Playwright / 本机 Chrome：7 组端到端流程全部通过。覆盖超管与管理员、普通账号拒绝、错误密码、分页筛选、Free／有效 Pro／到期 Pro 会员只读与设备额度展示、停用恢复、任免、单会话撤销、生成／停用兑换码、域名增删、审计筛选、请求失败重试、服务端撤销会话、角色变化、390px 窄屏深色与弹窗键盘焦点。连续两次退出重登后仍只有一台有效安装。
- API 完整回归：38 个测试文件／1230 项通过，无失败、无跳过；另用 JSON 报告核对计数。
- 根目录 typecheck、lint、build、api:generate 与 git diff --check 通过。OpenAPI 没有新增路径；会员响应收敛为单项 Pro 状态，兑换码仅接受 Pro 天数，移除赠点及买断冲突。
- 窄屏检查修复隐藏表格标签造成的页面横向溢出；表格内容仍可在容器内横向滚动。
- 测试用 8891／5175 服务、临时 SQLite 和随机凭据目录已清理；开发页面继续运行在 5173，独立演示 API 运行在 8787。业务库仍保留原 4 条迁移和 0 个账号。
