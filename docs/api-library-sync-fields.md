# 内容库同步 API 的字段与行为设计

2026-12-02 根据同级 `folinel-flutter` 的 Drift v1、仓储写入、阅读组件与备份校验整理。字段表描述客户端现状，后两节是服务端设计草案。现行实现与请求示例见[内容库 API](api-library.md)，机器可读契约见[OpenAPI](api/openapi.json)。

## Flutter 实际保存的字段

`?` 表示可空。客户端为新文章、批注、文件夹和标签生成 UUID。建议同步复用这些 ID，保持离线创建的引用有效。表中的字段名沿用 Dart 模型。

| 对象 | 本地字段 | 影响同步的行为 |
| --- | --- | --- |
| 文件夹 `Folders` | `id`, `parentId?`, `name`, `createdAt` | `parentId = null` 是根级。可多层嵌套。同一父级下名称按 `trim().toLowerCase()` 比较。删文件夹会删除子树及文件夹归属，受影响文章回到未归类。服务端需约束同账号父级、有效引用和无环树。 |
| 标签 `Tags` | `id`, `name`, `createdAt` | 扁平结构，同一内容库内按相同规则去重。删标签只解除该标签的关联。 |
| 文章 `LibraryEntries` | `id`, `canonicalUrl`, `sourceIdentity?`, `title`, `summary`, `author`, `coverUrl?`, `kind`, `savedAt`, `updatedAt`, `isRead`, `isStarred`, `isArchived` | 同一账号按规范链接或平台身份去重。`sourceIdentity` 来自 `[platformId, contentId]` 的 JSON 字符串，内容 ID 缺失时为 null。两个键各自命中不同文章时应报告冲突。标题允许空。摘要最多 240 个 Unicode 码点。`kind` 支持 `article/image/video/audio/mixed/text`。重新解析保留首次保存时间和三个用户标记，只改标记也要触发同步。 |
| 文章正文 `ContentBodies` | `entryId`, `markdown`, `plainText`, `resultJson` | 每篇一份。Markdown 用于重建阅读文档，纯文本用于搜索。`resultJson` 保存 `ParseResult` v1，含来源、作者、媒体等。详情读写建议使用结构化 `result` 对象，校验 `canonicalUrl`、来源身份与 `kind` 一致，再映射回本地字符串。列表只取元数据，避免改星标时传输整篇正文。 |
| 文章归类 `EntryFolders`、`EntryTags` | `entryId + folderId`，`entryId + tagId` | 一篇最多属于一个文件夹，可以附多个标签。读取可表示为 `folderId: null` 与去重的 `tagIds`。更新时移动文件夹或单独添加／移除一个标签，使两个设备添加不同标签的结果都得到保留。 |
| 划线与想法 `Annotations` | `id`, `entryId`, `quote`, `anchorsJson`, `style`, `color`, `hasHighlight`, `note`, `createdAt` | 笔记页按文章展示这些记录。每条批注引用一个选区，可跨多个文本块。`hasHighlight` 表示是否绘制划线，`note` 保存想法文字。样式、颜色与想法可以分别编辑。 |
| 阅读位置 `ReadingPositions` | `entryId`, `positionJson`, `progress`, `updatedAt` | 每篇最多一条。进度是 0～1 的有限数值。需保留完整位置，其他屏幕尺寸才能根据文本定位。建议线上传结构化 `position`，外层进度取其 `progress`。 |

删除文章会级联删除其正文、阅读位置、批注、文件夹和标签关联，以及本地展示缓存。文件夹和标签本身仍然存在。同步端需要传递删除结果，以免离线设备重连后仍显示旧文章或旧批注。

### 批注和阅读位置的 JSON

- `anchorsJson` 对应有序、非空的 `anchors` 数组。每个锚点含 `block`、`text`、`start`、`end`，可选 `id`（块 ID）、`document`（文档指纹）。`block` 为非负整数，范围按块文本的 UTF-16 偏移计算，`start` 含、`end` 不含。应保留完整块文本和锚点顺序，以便另一端能定位含 emoji 或跨段选区。
- `style` 取 `background`、`underline`、`wavy`。`color` 取 `pink`、`purple`、`blue`、`green`、`yellow`。`hasHighlight = true` 时 `note` 可以为空。设为 `false` 时，有想法便保留原批注、锚点和样式，仅有划线则删除记录。清空想法时仍有划线就保留划线，两者均空才删除。编辑想法只提交 `note`，避免旧编辑器覆盖另一端更新的颜色或锚点。
- `positionJson` 对应 ReaderPosition v1 的 `version`、`block`、`text`、`offset`（可空的 UTF-16 偏移）、`fraction`、`viewportOffset`、`progress`、`atEnd` 和可选 `id`、`document`。重新打开文章时可恢复阅读位置。接收到其他设备的进度和强制滚动当前正在阅读的页面是两种行为，后者留给客户端决定。

`ContentSummaries` 的发布日期、阅读时长、字数、开头摘录、封面请求头及尺寸、作者头像、缓存版本均可从正文和解析结果重建。列表可以返回需要的派生字段，客户端继续维护自己的缓存。解析结果内的媒体链接及元数据与现有客户端对应，媒体文件托管属于单独的存储需求。正文、引文、想法、锚点上下文及可能带签名的链接都属于私有数据。解析源 Cookie、认证头和设备凭据仅留在其凭据边界，服务端按允许的结构校验解析结果，日志只记录操作元数据。

## 如何接入现有实时通知

1. 手机用已绑定会话保存本人资源，服务端从 Bearer 确定账号，按账号检查文章、文件夹、标签、批注的引用。首次登录后合并本地库时保留稳定 ID，遇到同内容异 ID 时需返回可重映射的已有 ID，保证已有批注能关联到正确文章。
2. 建议写请求按对象提交变动字段，携带操作 ID 和该对象的基础版本。服务端在同一 SQLite 事务内保存数据、记录可拉取的变更或删除标记、递增账号版本。重复操作返回原结果。旧版本的同项编辑应返回冲突，让客户端拉取后保留用户编辑并重试。`updatedAt` 在 Flutter 中可表示正文重抓时间，不能充当所有写入的同步游标。
3. 事务提交后复用现有 `GET /api/v1/account/sync-notifications/stream` 唤醒同账号在线客户端。手机写入一次即可，服务端负责发布。现有无正文通知 POST 只代表信号，内容变更必须以实际数据事务为准。
4. 建议提供内容库变更读取接口，按上次**已应用**游标返回更新、删除及下一页游标。一个事务可变更多项，例如删除文件夹树，需要让客户端能一次应用全部受影响的归属，或能按固定快照分页取全。新设备从一致快照开始。断线重连时用同一读取接口追赶，写入本地 Drift 后再推进游标，订阅该数据的界面即可刷新。

## 建议的第一个 API 验收场景

先做文件夹创建、改名和读取，连上真实 SQLite 和已有 SSE。这一组只需要一个根级文件夹就能验证最核心的体验。设备 A 创建“待读”，设备 B 在线收到通知并从 API 读到该文件夹。B 断开期间 A 把它改为“本周”，B 重连后得到同一 ID 的新名字。另一个账号读不到该记录，写入回滚时两个客户端都看不到新版本。双设备验收使用符合现有设备权益的同账号会话。随后按归类关系接入标签、文章与正文，再接入批注和阅读位置。

## 核对源码

- Flutter Drift 模型与外键见 [数据库定义](../../folinel-flutter/lib/core/database/app_database.dart)。
- 去重、正文、标记、批注编辑和删除见 [内容仓储](../../folinel-flutter/lib/features/library/data/library_repository.dart)。名称及归属规则见 [归类仓储](../../folinel-flutter/lib/features/library/data/library_collections_repository.dart)。
- 笔记列表和划线写入见 [笔记面板](../../folinel-flutter/lib/features/reader/presentation/information/reader_notes_panel.dart) 与 [批注控制器](../../folinel-flutter/lib/features/reader/application/reader_annotations_controller.dart)。解析模型见 [Clip Kit](../../folinel-flutter/packages/clip_kit/lib/src/models.dart)。跨对象校验见 [备份记录校验](../../folinel-flutter/lib/features/backup/data/backup_archive.dart)。
- Flutter 通过 path 依赖使用 Reader Kit，定位格式见 [锚点](../../../reader_kit/packages/reader_kit_core/lib/src/reader_highlight.dart) 与 [阅读位置](../../../reader_kit/packages/reader_kit_core/lib/src/reader_position.dart)。服务器的提交后通知见 [同步服务](../apps/api/src/routes/sync-notifications/service.ts)。
