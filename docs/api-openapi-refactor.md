# OpenAPI 文档配置拆分

## 本步目标与边界

2026-11-28 用户选择先优化代码。本步只把 `src/app.ts` 中的 OpenAPI 配置、Better Auth 文档筛选和中文说明迁入 `src/plugins/openapi.ts`，入口继续负责路由组合和错误边界。这是职责整理，不承诺未经测量的性能提升。

不新增接口、依赖或迁移，不改变认证、设备规则、SQL、SSE 资源生命周期或客户端。后续通用错误整理、鉴权性能分析等仍须独立选择，不从优化清单推断连续实施授权。

## 第三方能力核对

核对日期：2026-11-28。复用已安装的 Elysia `2.0.0-rc.3` 和官方 `@elysia/openapi` `2.0.0-rc.1`（MIT），不升级或引入 Elysia v1 插件。

- 已查阅官方 `elysiajs/elysia-openapi` 仓库 README 的 `enabled`、`path`、`documentation` 配置，并核对已安装包的 `dist/index.mjs`、`dist/types.d.ts` 和 `dist/openapi.d.ts`。官网 v2 页面本次访问返回 403，版本行为以安装包及项目回归为准。
- 官方插件可以合并外部 `documentation.paths` 和 `components`，足以承接现有 Better Auth 文档及 SSE MIME 修正。工厂直接返回官方 `openapi(...)`，仍由根 app 挂载，不额外包裹一层 Elysia。
- 附加路径类型来自官方 `toOpenAPISchema` 的返回值；现有 Better Auth schema 类型及插件 OpenAPI 3.0／3.1 声明交集不一致的兼容断言留在文档模块，运行结果用契约测试和全文比对验证。
- Bun `1.4.4` 负责运行／生成，Node.js `24.22.1` 负责现有开发工具；Drizzle／PostgreSQL 集成不调整。React／Flutter 继续消费原 OpenAPI，无客户端契约迁移。本步不在请求中读取 TypeScript 源文件。

## 请求行为与失败情况

| 场景 | 保持的行为 |
| --- | --- |
| `API_DOCS_ENABLED` 未设置或为 `false` | `/docs`、`/docs/json` 返回项目 404 |
| `API_DOCS_ENABLED=true` 或构造 app 时显式开启 | `/docs` 为文档页，`/docs/json` 为 OpenAPI；原生文档格式不包 `{ data }` |
| 环境变量为其它值 | 构造 app 时抛出固定配置错误 |
| 原生认证文档 | 仍只公开密码登录、查询会话和退出，保持字段过滤、设备头、响应及中文说明 |
| SSE 文档 | 使用本 app 的路由生成，保留 `text/event-stream` 成功响应及原错误契约 |
| 其它请求及异常 | 路由顺序、前置检查、鉴权、状态码、错误脱敏和可选 auth handler 挂载保持原样 |

构造流程：`createApp` 读取文档开关，创建本 app 的 SSE 路由及附加路径，然后按原顺序组合业务路由，调用 `createOpenApiPlugin` 挂载官方文档插件。新模块只整理文档，不持有 SSE hub 或连接数据库。

## 验证结果

实现前已保存当前工作区 `app.ts` 和 `docs/api/openapi.json`，使用这份快照核对本步变化，不以已有大量未提交改动的 Git HEAD 为基线。

已复用现有行为测试，没有新增只验证文件搬迁的测试。所有验证使用占位认证／数据库配置，隔离库 URL 置空，不读取实际环境凭据或启动真实数据库。

| 检查 | 本步结果 |
| --- | --- |
| OpenAPI、健康检查、SSE 契约专项 | 3 个文件、65 项通过（包含在完整常规测试中） |
| `bun run test` | 27 个文件、887 项通过；17 个隔离库文件、783 项跳过 |
| API 单独类型检查及 workspace 类型检查 | 通过；后者由 `bun run build` 执行 |
| `bun run lint` | API／管理端检查通过 |
| `bun run build` | 类型检查和既有管理端构建通过，无部署 |
| `bun run api:generate` 与改动前快照比较 | 360653 字节、34 个路径，逐字节一致 |
| 原实现与拆分后结构核对 | 文档转换逻辑保持原文；`createApp` 函数体仅替换插件工厂调用；插件配置仅替换参数名 |

OpenAPI SHA-256：`50d99301ef7741e6f39ff561e6fdb5b49cdbb4cfdd8f8c5ade2203f4c913116b`。

本步验证没有覆盖真实 PostgreSQL、SMTP 或代理环境，不把上一连接池步骤的真实库结果计入本次通过数量。现有生成脚本和运行方式不变：根目录 `bun run dev`，文档按原规则通过 `API_DOCS_ENABLED=true` 开启，静态契约使用 `bun run api:generate` 更新。

## 完成状态与后续

`app.ts` 由 437 行缩短为 74 行，文档配置集中在 384 行的 `plugins/openapi.ts`。本步收益是职责更清楚：阅读路由入口不必穿过文档翻译和 schema 整理，后续修改文档也有明确位置；未进行性能基准测试。

代码维护模块的连接池保护和本步 OpenAPI 拆分已完成。通用错误整理、重复鉴权查询评估及真实库 CI 等仍待独立选择；本步交付后停止。接口、依赖、数据库 schema／迁移与客户端源码保持本步开始时的状态。

