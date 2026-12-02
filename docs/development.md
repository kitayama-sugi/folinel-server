# 开发流程

当前采用 Elysia 2 RC + Bun 的自管服务器架构。每次只完成一个可验证功能，用户阅读代码并确认后再继续。

## 一个步骤的顺序

1. 核对现有依赖、官方文档、版本、许可证和失败场景，记录复用方案与缺口。
2. 定义行为、请求、响应、错误、权限和幂等性；需要数据时才设计表与生成迁移。
3. 先写表达行为的测试，再实现；不为层次创建空文件。
4. 用官方工具生成 schema、迁移、环境类型和 OpenAPI，然后审查。
5. 运行相关测试及 `bun run typecheck`、`bun run lint`、`bun run test`、`bun run api:generate`、`bun run build`。
6. 解释本步改了什么、如何运行、成功／失败如何验证，然后停下来等确认。

## HTTP 与数据边界

- 项目成功响应 `{ data: ... }`，错误 `{ error: { code, message } }`；未来 Better Auth 原生接口遵循实际库契约。
- 按功能建立路由，HTTP 输入输出留在路由；service 接收明确参数，不接收整个 Elysia context。
- 请求／响应 schema 与数据库表是两个边界，不把密码、内部字段或整张表直接暴露给客户端。
- API 使用服务器 PostgreSQL。真实数据库测试只用显式隔离测试库；运行中的服务不自动迁移。
- 不记录密码、验证码、token、Cookie、数据库凭据、用户正文或 AI 输入。
- Elysia RC 的 API 与插件版本必须一起核对；API 使用 Bun 运行及测试。
- `bun run test` 运行 API 测试。
- 认证 schema 使用所选认证库支持的官方工具生成；运行时不自动建表。
- 不擅自创建云端资源、部署、调用真实 SMTP 或执行生产迁移。

当前 API 入口见 `apps/api/src/index.ts`，完整架构目标及账户限制以根目录 [AGENTS.md](../AGENTS.md) 为准。
