# 个人内容库与跨设备同步

同一账号在手机上保存后，服务器把内容写入 SQLite，再通过 SSE 通知在线设备。每台设备从 API 拉取变更，在本地写入成功后保存自己的同步位置。以下内容库路径均以 `/api/v1/account/library` 为前缀，使用已绑定设备的 `Authorization: Bearer …`。服务端从会话确定账号，管理员访问自己的内容库也遵循相同规则。

## 正文磁盘压缩

`library_body.data` 在服务端写入时使用 Zstd 级别 3（frame checksum）压缩为 SQLite BLOB，读取由 Drizzle 自定义字段还原。
压缩对象是完整 `{ markdown, plainText, result }`，保留 HTML、解析结果与媒体 URL，HTTP 契约不变；这不是仅保留 Markdown 的格式裁剪。
已有 TEXT JSON 可继续读取并在下一次保存时压缩。显式批量转换须停服后运行 `bun scripts/compress-library-bodies.ts /绝对路径/folinel.sqlite`；逐行验证还原，事务提交，重复执行跳过 BLOB。
不新增 schema 迁移，不在启动时批量改库。回滚到压缩前代码前须先停服，以同一命令追加 `--restore-text` 把 BLOB 解压回 TEXT，验证完成后才能切旧版本。

正文重存覆盖当前行；`library_change` 保存变更定位，按账号分批保留最近10,000条。新版 `library_upload_state` 按客户端保留最后回执及永久防重放水位，旧 `library_receipt` 不再新增。它们不是正文历史版本。过期游标通过完整快照恢复。

## 批注、位置与回执存储优化

划线／想法／短笔记共用的 `library_annotation.data`，以及 `library_position.data` 使用自适应 Zstd level 3：JSON 小于 128 字节直接保留 TEXT，其余仅在压缩后更小时写 BLOB。读取恢复完全相同的 JSON，查询键、版本、字段时钟与索引仍保持可查询字段。
`library_receipt.digest` 由 64 字符 SHA-256 十六进制 TEXT 改为原始 32 字节 BLOB，业务层读取仍返回原十六进制摘要，重复提交／冲突判定不变。
上述改动不改变列声明或 HTTP 契约。已有 TEXT 仍可读取；停服后运行 `bun scripts/optimize-library-storage.ts /绝对路径/folinel.sqlite` 批量转换；追加 `--restore-text` 可还原这三类字段，以便回滚至仅正文压缩版本。正文仍使用独立的维护命令。
自动清理与开发期显式清空规则见下方“有界回执与过期游标”。

## 提交修改

`POST /mutations` 每次接受一个 `{ operationId, client: { id, sequence }, change }`。创建对象时由客户端生成小写 UUID，离线操作在重试前保留原 `operationId`、对象 ID 和请求内容。成功返回 `{ "data": { "id": "…", "version": "12" } }`。回执中的版本描述这次操作的结果。账号可能还有其他设备的修改，本机的同步位置由下文的读取流程推进。

| `change.type` | 提交内容及效果 |
| --- | --- |
| `folder.create`、`folder.rename`、`folder.move`、`folder.delete` | 创建传 `id`、`name`、`parentId`（根级为 `null`），可传 `createdAt`。更新和删除带 `baseVersion`。同父级名称去重，移动时检查循环。 |
| `tag.create`、`tag.rename`、`tag.delete` | 创建传 `id`、`name`，可传 `createdAt`。改名与删除带标签版本。名称在本人库内去重。 |
| `entry.save` | 首次保存传 `id`、`title`、`summary`、`author`、`coverUrl`、`markdown`、`plainText`、解析结果 `result`，可传 `savedAt`。重抓同一篇时带其 `baseVersion`，保留保存时间、标记和归类。按 `result.canonicalUrl` 或平台＋内容 ID 去重，首次保存若命中另一 ID，使用回执中的已有 ID 重映射本地引用。两种键分别命中不同文章时返回 409。 |
| `entry.flags`、`entry.folder`、`entry.tag` | `id` 是文章 ID，`baseVersion` 取自读到的文章。标记只传本次要改的 `isRead`、`isStarred` 或 `isArchived`。文件夹传 `folderId`（`null` 移出）。标签一次传一组 `tagId` 和 `enabled`。详情里的 `tagIds` 是当前关联的列表。 |
| `entry.delete` | 传文章 `id` 和 `baseVersion`，删除文章及其从属数据。 |
| `annotation.create`、`annotation.edit`、`annotation.delete` | 批注是划线、想法和笔记页共用的记录。创建传 `id`、`entryId`、`quote`、`anchors`、`style`、`color`、`hasHighlight`、`note`，可传 `createdAt`。编辑带批注版本与变动字段，用 `selection: { quote, anchors }` 更新选区。取消划线后保留想法和定位，划线与想法均空时删除。显式删除传批注 `id` 和版本。 |
| `position.save`、`position.delete` | `id` 是文章 ID。保存传 ReaderPosition v1 的 `position`，第一次用 `baseVersion: "0"`，之后用阅读位置的版本。删除带位置版本。 |

例如手机与电脑都读取了版本 `7` 的同一篇文章，分别提交下面两条请求，两端最后都会读到加星且带标签的文章。示例中的标签已存在。

```json
{"operationId":"00000000-0000-4000-8000-000000000001","change":{"type":"entry.flags","id":"00000000-0000-4000-8000-000000000010","baseVersion":"7","isStarred":true},"client":{"id":"00000000-0000-4000-8000-000000000031","sequence":"1"}}
```

```json
{"operationId":"00000000-0000-4000-8000-000000000002","change":{"type":"entry.tag","id":"00000000-0000-4000-8000-000000000010","baseVersion":"7","tagId":"00000000-0000-4000-8000-000000000020","enabled":true},"client":{"id":"00000000-0000-4000-8000-000000000032","sequence":"1"}}
```

数据、账号版本、变更记录及操作回执在同一事务中提交。网络中断后重发同一请求可取回原回执，同一客户端复用已处理序号提交不同操作 ID 或内容会收到 `409 LIBRARY_CONFLICT`。修改已被另一端更新的同一字段并产生不同值时也会发生冲突。客户端应取回当前详情、保留用户草稿，合并后以新版本、新操作 ID 和新序号提交。非法字段或游标返回 422，缺失或他人对象返回 404，认证及设备资格使用现有 401／403 错误。

## 新设备首次同步

1. `GET /snapshot?limit=100` 返回 `{ data: { version, items, nextCursor } }`。空库返回 `"0"`、`[]`、`null`。`items` 每项包含 `resource`、`id`、`entryId`。`annotation` 和 `position` 带所属文章 ID，其余为 `null`。
2. `nextCursor` 非空时原样进行 URL 编码，带上首个 `version` 请求 `/snapshot?version=…&after=…&limit=100`。每页 1–200 项。快照按账号版本固定索引，期间有新版本则续页返回 409，丢弃本轮临时索引，从第一页重新开始。
3. 通过下表的详情接口加载资源。索引顺序允许批注先于文章、子文件夹先于父文件夹。使用临时集合或先收齐索引，再按依赖写入本地。详情始终返回读取时的当前状态，读取时若已删除，按缺失处理。
4. 最后一页的 `nextCursor` 为 `null`。将本地镜像和该快照的 `version` 一起保存，然后从该版本请求增量，补齐读取详情期间提交的变更。

| 详情接口（GET） | 响应 `data` |
| --- | --- |
| `/folders/:id`、`/tags/:id` | 文件夹或标签，含版本与创建时间 |
| `/entries/:id` | 文章元数据、标记、`folderId`、`tagIds` 和 `body: { markdown, plainText, result }` |
| `/annotations/:id` | 批注、选区锚点和想法 |
| `/entries/:id/position` | 阅读位置和进度。文章存在但暂无位置时是 `null` |

浏览列表可用 `GET /entries`、`GET /tags`、`GET /entries/:id/annotations`，均支持 `afterId` 和 `limit`（默认 20，最多 100），返回 `{ items, nextId }`。文章列表仅含元数据和归类。`GET /folders` 返回文件夹全集和账号版本。已有文件夹创建／改名入口仍可使用。[文件夹契约](api-library-folders.md)

## 在线通知与断线补拉

- 连接 `GET /api/v1/account/sync-notifications/stream?afterVersion=…`，携带本人 Bearer。建连和重连都会收到当前状态。`sync-notification` 事件可合并，收到较大版本时，从本机**最后已应用**的位置开始拉取。内容写入会自行发布通知，客户端只需提交一次写入。
- `GET /changes?afterVersion=7&limit=50` 读取 `(afterVersion, untilVersion]`。第一页省略 `untilVersion`，服务端返回本轮上界、`changes`、`nextVersion` 和 `hasMore`。每页 1–100 项。后续页使用上页 `nextVersion` 作为 `afterVersion`，沿用同一 `untilVersion`。上界之后的新写入由下一轮拉取。版本用规范十进制字符串传输，可按大整数比较。
- `changes` 按版本升序返回 `{ resource, id, entryId, version, deleted }`。更新按资源类型读取当前详情，删除按下列规则应用。客户端可暂存一轮变更，统一处理本地外键。应用和保存游标保持原子，掉线或失败就从上一个已保存游标重试。最后一页 `nextVersion` 等于本轮上界。旧的纯通知 POST 仍可能产生没有资源记录的版本，空页也应处理返回的游标。
- **删除规则**：文章删除同时清理本地正文、归类关联、批注、阅读位置和展示缓存。标签删除清理该标签及其全部文章关联。文件夹子树中的每个文件夹都有删除记录，清除指向这些 ID 的文章归属，文章回到未归类。上述隐含变化无需逐个等待文章或批注的第二条事件。笔记／位置的单独删除只影响对应记录。
- 库内只保存最新对象、按账号分页的变更索引和幂等回执。详情接口读取最新内容。客户端持久化自己的已应用游标，服务端保留变更索引和回执供断线追赶。当前通知通道支持单机单实例。[SSE 事件契约](api-sync-notification-stream.md)

## SQLite 与接入依据

已有 SQLite 库先停止 API，在 workspace 根目录运行 `bun run --cwd apps/api db:migrate` 再启动。迁移 `0005_library_content.sql` 创建内容表并将已有文件夹的最后版本纳入变更索引。仅对尚不存在的新文件使用 `db:init`。

本次沿用项目锁定的 Elysia `2.0.0-rc.3`、Zod `4.6.7`、Drizzle ORM `0.45.2`、libSQL 客户端 `0.18.0`、Better Auth 及既有 SSE。复合外键约束同账号引用，字段冲突、幂等回执与同步游标由业务层维护。Flutter 使用结构化的解析结果、锚点及位置，可映射回 Drift 的 JSON 列。服务器保存文本、解析结果和媒体链接。字段来源与机器可读契约见[Flutter 字段对照](api-library-sync-fields.md)与[OpenAPI](api/openapi.json)。依赖依据见 [Drizzle 约束](https://orm.drizzle.team/docs/indexes-constraints)和 [Elysia 校验](https://next.elysiajs.com/essential/validation)。


## 有界回执与过期游标（2026-12-08）

新版 mutations 增加 `client: {id: UUID, sequence: 十进制正整数字符串}`，在客户端冻结请求时原子保存，串行上传。账号＋客户端仅保留最新操作回执；相同序号请求内容不同返回409，低于已处理序号返回409 `LIBRARY_OPERATION_EXPIRED`。开发期已取消90天过渡，所有缺少 `client` 的请求立即返回409 `LIBRARY_PROTOCOL_REQUIRED`，不读取旧回执或重放。

部署后直接按账号分批保留最新10,000条变更，不再等待升级期。`GET /changes` 游标低于已清理下界返回410 `LIBRARY_CURSOR_EXPIRED`，客户端需暂存一致完整快照后事务应用，并保留本机待发修改。实施与部署见 [存储自动维护](storage-maintenance.md)。
