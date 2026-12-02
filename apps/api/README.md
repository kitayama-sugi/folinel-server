# Folinel API

生产运行使用 [systemd 部署手册](../../README.md)。接口见 [OpenAPI](../../docs/api/openapi.json) 和[内容库接入说明](../../docs/api-library.md)。

本地开发从 workspace 根目录安装依赖并配置 `apps/api/.env`。使用独立的本地 SQLite 路径，新文件运行 `bun run --cwd apps/api db:init` 初始化，已有文件在停服后运行 `bun run --cwd apps/api db:migrate` 升级。`bun run dev` 启动开发服务，`bun run test` 运行隔离测试。
