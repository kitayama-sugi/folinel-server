# 文档入口

[管理后台与联调](admin-web.md) · [部署、更新与换机](../README.md) · [OpenAPI 契约](api/openapi.json) · [内容库与跨设备同步](api-library.md) · [首个超级管理员](admin-bootstrap.md)

开发时参阅 [API 架构](api-architecture.md)、[Flutter 字段对照](api-library-sync-fields.md)、[Free／Pro／Pro+ 会员](api-memberships.md)、[设备规则（Free 2 台，Pro／Pro+ 不限）](api-device-management.md)、[App 扫码登录桌面](api-qr-login.md)、[SQLite 运行基线](api-sqlite-complete.md)及[后续工作](remaining-work.md)。各业务接口的请求、响应和错误模型由项目生成的 OpenAPI 统一发布。

[2026-12-04 正式部署与公网同步容量复测](production-sync-capacity-2026-12-04.md)

- [2026-12-10 HTTP JSON 压缩与 SSE 排除](http-json-compression-2026-12-10.md)：Caddy gzip、同版本传输验证、正式重载与配置回滚。

- [存储自动维护](storage-maintenance.md)：串行回执、变更下界、认证过期清理与日志／发布目录维护。

- [Pro+ 与每月 AI 点数](api-ai-points.md)：月度额度、输入／输出字数、预留结算和当前实施边界。

- [Turso 内容同步迁移与服务器验收](turso-sync-migration.md)：后端逐请求鉴权、账号分库与设备退出的服务器实测，以及 Linux 双副本的[本地示例](examples/turso_sync_smoke.dart)。正式同步仍走现有 API。
