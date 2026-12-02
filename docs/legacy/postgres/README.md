# PostgreSQL 实现历史

2026-12-01 全量迁移到全新 SQLite 后归档。此目录保存当时的 PostgreSQL schema、迁移元数据、连接池及专用测试／HTTP fixtures，便于追溯既有约束和测试意图；不参与当前构建或测试，不是可直接执行的独立应用。相对源码导入按历史位置保留。旧数据库本身未搬迁、清空或删除。

当前库在 `apps/api/src/db/sqlite/`，迁移在 `apps/api/drizzle-sqlite/`；当前完整回归以 `bun run test` 为准，真实 SQLite 测试不需要启动 PostgreSQL。请勿对现有 PostgreSQL 执行此目录命令来“完成”SQLite 切换。详见 [当前迁移说明](../../api-sqlite-complete.md)。
