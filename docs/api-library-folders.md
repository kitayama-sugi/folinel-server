# 本人内容库文件夹

已绑定的本人 Bearer 可操作任意层级的文件夹。`POST /api/v1/account/library/folders` 接收客户端生成的小写 UUID `id`、`name` 和可空或省略的 `parentId`。`createdAt` 由服务端首次保存时生成。同一账号下相同 ID、父级和名称的重试返回当前记录。`PATCH /api/v1/account/library/folders/:id` 接收 `name` 和 `baseVersion`（该文件夹最后一次修改的规范十进制正整数字符串）。名称已经是目标值时重试成功。旧版本试图覆盖较新的不同名字时返回 409。创建与改名均返回 200 `{ data: { id, parentId, name, createdAt, version } }`。

`GET /api/v1/account/library/folders` 从同一事务返回 `{ data: { folders, version } }`。`version` 是账号通知版本，首次为 `"0"`。第一版每账号最多 10,000 个文件夹，读取完整快照，按 ID 排序。客户端订阅已有 SSE，首次连接、重连或收到较新版本时拉取快照，应用到本地后记录版本。文件夹数据与账号通知版本在同一事务提交。重复写入、冲突和回滚都不会发布新版本。

名称去首尾空白，规范名称按 Unicode 小写比较，同一父级（包括根级）唯一。名称上限 128 个 Unicode 码点，拒绝空名与控制字符。未知及他人父级／改名目标统一 404，同名、ID 占用、容量和改名版本冲突为 409，无效输入为 422。服务端仅从会话确定归属。不同账号可有相同 UUID 和文件夹名称。

复用现有 Elysia 2 RC 路由校验、Better Auth 会话、Drizzle 复合键、SQLite 事务队列和 SSE。Drizzle 的 SQLite 索引与约束见 https://orm.drizzle.team/docs/indexes-constraints 。两个条件唯一索引分别覆盖根级和非根级，解决 SQLite 可空父键的唯一性。契约和迁移只涉及文件夹。

## 升级与运行

已有 `0003` 或之后的 SQLite 业务库，停止 API 后在项目根目录运行 `bun run --cwd apps/api db:migrate`，再用 `bun run dev` 启动。升级命令校验已应用迁移的 hash、时间、业务表与外键，应用官方迁移 `0004_library_folders`，重复执行返回当前版本。新机器首次建库仍用 `db:init`。

文件夹快照的 `version` 用于判断何时刷新这份列表。其他资源接入后应分别追踪其读取进度。

## 验证结果

2026-12-02 在隔离 SQLite 文件运行 38 个测试文件，1,213 项全部通过。双设备场景使用有效 Pro 账号的两个不同设备会话。Bun HTTP 测试验证保存后收到 SSE、快照名称与版本一致、过时改名返回 409。已有文件升级测试验证原记录保留、重复运行无需迁移，以及错误历史被拒绝。类型检查、lint 和构建均通过，重新生成 Drizzle 迁移未发现差异。
