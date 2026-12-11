# Turso 内容同步迁移方向

目标是用新版 **Turso Sync** 管理 Flutter 内容库副本，减少自行维护的上传回执、增量游标、快照恢复和内容通知。账号、会话、设备、会员、兑换码、审计与 AI 点数继续由现有 Elysia 后端管理。优先评估在现有服务器自托管；无需为原型开通云账号。正式环境目前仍使用[原内容同步协议](api-library.md)。

## 已确认的笔记冲突规则（2026-12-10）

首版采用 Turso 默认的 [last push wins](https://docs.turso.tech/sync/conflict-resolution)：两台设备修改同一条笔记的同一字段时，以服务端最后成功接收的推送为准，不按设备上的编辑时间选版本。应用不为被覆盖的文字另存冲突草稿。若一端已经删除笔记，另一端拉取时仍有未推送的编辑，也按 Turso 默认行为处理，不自动恢复该笔记。

普通断网时仍保留本机已写入的修改，恢复连接后再推送。这项决定仅适用于迁入 Turso 的内容；切换前，现有 API 继续执行原有的 `409 LIBRARY_CONFLICT` 契约。

## 后端第一步：同步请求鉴权与账号选库

`GET /api/v1/account/library/turso-access` 只接受原登录的 `Authorization: Bearer …`。复用内容库的 `withOwner`：事务内检查本人会话、账号状态、设备绑定及当前设备额度。成功返回 `200 {"data":{"ownerId":"…"}}` 和同值的 `X-Folinel-Sync-Owner` 响应头；不缓存，不发放另一种长期令牌。没有有效绑定会话返回 `401 UNAUTHORIZED`，停用等无权状态返回 `403 FORBIDDEN`，均不带选库响应头。该查询确认身份，不负责创建数据库。

服务器隔离测试使用现有 Caddy 2.6.2 的 [forward_auth](https://caddyserver.com/docs/caddyfile/directives/forward_auth) 和 `reverse_proxy`，无需新增 npm 依赖。Dart SDK `0.1.0` 的 `authToken` 会在协议请求上发送 Bearer；本步只转发普通推拉使用的 `POST /v2/pipeline` 和 `POST /pull-updates`。代理清除客户端自报的选库头，每次请求调用上述 API，只按其成功响应匹配运维预设的账号与独立回环上游。未分配库的账号拒绝转发；登录凭据不传入 `tursodb`。已开始的请求不承诺因随后退出而回滚，下一次请求须重新鉴权。

### 现有服务器实测（2026-12-10）

候选 API、测试用 [Caddy 配置](../deploy/turso-sync-test.Caddyfile)、官方 `tursodb 0.8.4` 和 [Dart 客户端](../apps/api/tests/fixtures/turso-sync-client.dart)均已上传到 `whispera.ink` 所在的 Linux x64 服务器。使用服务器的 Bun `1.4.5`、Caddy `2.6.2`，在独立的 systemd 网络命名空间内实际运行。[验收程序](../apps/api/tests/fixtures/turso-sync-gateway.ts)在临时 SQLite 中创建账号，通过候选 API 的密码登录取得真实设备会话。两个测试账号各有一个独立的 Turso 进程和数据库，第三个账号不分配内容库。

| 验收项 | 服务器上观察到的结果 |
| --- | --- |
| 同账号推拉与冲突 | 第一个 Dart 副本写入并推送，第二个拉取读到该笔记。两端分别编辑同一字段，依次推送后，两端都只读到后推送的文字。 |
| 账号隔离与转发 | 两个账号在同名表、相同笔记主键下各自写入，拉取后只读到自己的文字。伪造选库头不改变路由；用测试接收端检查，登录与设备凭据均未传到数据服务。 |
| 会话撤销与设备额度 | Free 账号第三台设备登录返回 `409`。其中一台已登录设备退出后，其 Dart SDK 下一次 `push()` 和 `pull()` 均收到 `401`，同账号另一台仍能访问同步服务。 |
| 拒绝条件 | 无会话返回 `401`；有效但未分库的账号返回 `403 TURSO_DATABASE_NOT_ASSIGNED`；网关的非同步路径返回 `404`。 |

在服务器上从空库连续执行两次均通过。测试账号、内容和进程已清理。正式 API、Caddy 的主进程未变，测试后公网 `https://whispera.ink/health` 返回 `200`。服务器暂留仅 root 可访问的候选包，登录服务器后运行 `/var/tmp/folinel-turso-test.wfMQANLB/run-check.sh` 可用新临时库复验。该脚本与正式数据库、域名路由隔离，没有常驻的公网 Turso 端点。

本轮 API 回归为 47 个文件、1353 项；类型检查、lint、构建和 Dart 静态分析通过。[OpenAPI](api/openapi.json)已记录新增的本人鉴权接口。两个测试库在同一个临时系统用户下运行，验证了网关按账号选库与 Linux SDK 普通推拉。生产部署的文件权限隔离、自动建库、长期承载量，以及真机通过公网同步仍待验证。

## 能力核对（2026-12-10）

| 组件 | 与 Folinel 的关系 |
| --- | --- |
| [Turso Sync](https://docs.turso.tech/sync/usage) | 本地写入后 `push()`，另一副本 `pull()`；拉取会重放未推送修改。官方[状态页](https://docs.turso.tech/feature-status)将 Sync 列为 Beta，嵌入式数据库引擎已可用于生产。 |
| [本地同步服务器](https://docs.turso.tech/sync/local-sync-server) | `tursodb --sync-server` 实现与云端相同的协议。官方定位为本地开发测试，默认无认证。 |
| [`turso_dart 0.1.0`](https://pub.dev/packages/turso_dart/versions/0.1.0) | [官方 Dart 指南](https://docs.turso.tech/connect/dart)列出的包，MIT，Dart `^3.12.0`；发布包暴露 `connectSync`、`push`、`pull` 和 isolate 接口，Rust SDK 使用 `0.6.1`。 |
| [`libsql_dart`](https://pub.dev/packages/libsql_dart) / [`drift_libsql`](https://pub.dev/packages/drift_libsql) | 前者是旧 libSQL 路线，含独立离线写入模式；后者 `0.1.0` 依赖 `libsql_dart ^0.6.0`。这不是新版 Sync 的 Drift 适配。 |
| 当前两端 | Flutter 通过 Drift `2.35.4` 和 `NativeDatabase` 访问本地 `folinel.sqlite`；后端通过 `@libsql/client 0.18.0`、Drizzle `0.45.2` 打开本地 SQLite。只改后端连接地址不会迁移同步协议。 |

## 本地原型：环境与验收口径

使用官方 [Turso CLI v0.8.4](https://github.com/tursodatabase/turso/releases/tag/v0.8.4) 的 Linux x64 发布包，按发布摘要校验，仅监听 `127.0.0.1`。本机为 Flutter `3.50.0` / Dart `3.14.0`。所有服务端文件、客户端副本和合成笔记放在新建临时目录，独立于正式 API 和客户端数据目录。

服务命令为 `tursodb <临时目录>/server.db --sync-server 127.0.0.1:<空闲端口>`。两个客户端各自调用 `connectSync(SyncDbConfig(副本路径, remoteUrl: 回环地址, clientName: 副本名, bootstrapIfEmpty: false))`。`bootstrapIfEmpty: false` 用于首次离线创建；首次取得已有远端数据需显式 `pull()`。不要用另一个 SQLite 写连接同时打开 Turso 管理的副本。

- **持久性与双向同步**：服务未启动时在 A 写入；以新客户端进程重开文件，确认数据仍在。推送失败后启动服务，A 推送，B 拉取；对照两端实际数据。重复推拉、停止并重启服务后再验证。
- **并发与删除**：让 A、B 从同一版本分别改正文／收藏，再改同一段正文；控制推送先后，检查两端最终读到的内容。另测 A 删除且 B 有未推编辑，区分正常删除、恢复及冲突。官方[默认规则](https://docs.turso.tech/sync/conflict-resolution)是最后**推送**者胜出，与当前同字段冲突返回 `409` 的契约不同。
- **Drift 与界面**：仅复制现有 `AppDatabase` 和生成的表定义，在临时库使用 `AppDatabase.connect`、同一个 Turso 连接及 Drift 公开的 `DatabaseDelegate`。用文章和批注两张表检查：远端更新后直接查询、已打开组件的 `watchSingle()`、以及拉取后通知 Drift 的效果。这个原型不构成可供业务使用的完整执行器。
- **依赖代价**：在 Flutter 完整清单和锁文件的副本中实际解析 `turso_dart: 0.1.0`，不使用 `dependency_overrides`。Drift 保持 `2.35.4`，但会改变 11 个依赖项，包括 `sqlite3 3.9.1 → 3.5.2`、`hooks 2.2.0 → 1.0.3`、`code_assets 2.2.0 → 1.0.0`、`objective_c 9.6.4 → 9.3.0` 及 `shared_preferences_foundation 2.6.2 → 2.5.7`。正式客户端仍用原锁文件。解算成功不等于已验证 Android、iOS 或桌面发布构建。

### 两个 Dart 副本的实测结果（Linux x64）

未修改的 `turso_dart 0.1.0` 通过 `dart build cli` 原生构建。用同一二进制分次启动 A、B，每次操作均为独立进程，仅依赖各自的磁盘文件恢复状态。以下来自实际查询结果：

| 场景 | 结果 |
| --- | --- |
| 服务尚未运行，A 首次建库、写入、推送 | 推送返回连接错误。重开 A 仍能读回笔记；服务启动后 A 推送，空的 B 拉取得到同一条。重复推拉没有新增重复行。 |
| 已同步后停服务，A 再编辑 | 推送失败时 B 保持旧值。重启服务和客户端，A 重新推送，A、B 最终都读到离线修改。 |
| 同一行，A 仅改正文、B 仅改收藏 | A 先推送；B 在有待推收藏时拉取，读到新正文且仍为收藏；B 推送后两端一致。结论限于此例的局部 `UPDATE`。 |
| 同一行同一正文，A、B 各自编辑，依次推送 | 两次推送都成功，最终两端只读到 B 的文字，没有返回原协议的冲突错误。 |
| A 删除，B 改了文字还没推送 | B 拉取后该行消失，B 再推送也没有恢复编辑，两端最终都查不到该行。 |

用官方 `@tursodatabase/sync 0.8.4` 与同版本服务端独立对照，基本推拉、同字段覆盖及上述删除场景结果一致。表中最后两项作为首版笔记冲突规则的验收用例。

### Drift 与已打开的 Flutter 组件

Linux 上的 Flutter 组件测试通过。用 Folinel 现有生成的 `LibraryEntries`、`Annotations` 和 `AppDatabase.connect`，在 A 的 Drift 事务中写入文章和批注，B 的 `StreamBuilder` 订阅 `watchSingle()`。之后 A 更新批注并推送：

1. B 的 `pull()` 返回 `true`，用同一个 Drift 查询直接 `getSingle()` 已得到新文字。
2. 此时已经挂载的组件仍显示旧文字。对 B 调用 `notifyUpdates({TableUpdate.onTable(db.annotations)})` 后，原订阅重新查询并显示新文字，无需重开页面。

此测试使用真实本地服务与实时时钟的 widget test binding。`pull()` 只告诉调用方是否有变化，不提供变更表清单；测试已知只改了批注，正式接入应覆盖全部可能受影响的内容查询。尚未验证完整应用、目标设备构建、后台调度和所有业务表。现有 API 的类型、lint 和 47 个文件／1349 项回归也通过，它们验证的是原 API。

### 复验最短路径

仓库保留了[两副本最小示例](examples/turso_sync_smoke.dart)。以下命令从后端仓库根目录开始，使用 Dart 3.14、`tursodb 0.8.4`，以及 `turso_dart` 构建所需的 Rust 工具链。示例端口 `18439` 需空闲。所有命令均在开发机执行：

```sh
work=$(mktemp -d)
dart create --template=console --no-pub "$work/probe"
cp docs/examples/turso_sync_smoke.dart "$work/probe/bin/probe.dart"
cd "$work/probe"
dart pub add turso_dart:0.1.0
dart build cli --target=bin/probe.dart --output=build/probe
build/probe/bundle/bin/probe write 18439
pwd
```

最后一行显示临时包路径。在另一终端进入这个路径，前台运行 `tursodb server.db --sync-server 127.0.0.1:18439`。确认监听成功后回到第一个终端：

```sh
build/probe/bundle/bin/probe push 18439
build/probe/bundle/bin/probe pull 18439
```

A 在无服务时写入中文和 emoji，重开后先校验原文再推送；B 使用另一个文件拉取，校验笔记条数和原文。在本机已验证重复推拉也通过。结束时在服务终端按 `Ctrl+C`，再移除本次新建的临时目录。

## 从原型到正式切换

1. **划分内容库。** 优先每账号一个独立内容库，只放文章、正文、文件夹、标签、批注与阅读位置。客户端本机 AI 配置、凭据、缓存、旧同步工作表与服务端共享业务库均不参与复制。[表／操作级权限](https://docs.turso.tech/sdk/authorization/fine-grained-permissions)和客户端按 `user_id` 过滤都不是账号行隔离方案。库数量、资源占用与生命周期需实测。
2. **服务器鉴权。** 候选 API 的逐请求鉴权、预分配账号选库、SDK 普通推拉与单设备退出已在现有服务器验证。正式接入还要确定建库与回收方式、并发限额、长轮询取消和资源占用。继续沿用 Free 两台、有效 Pro／Pro+ 不限及停用／撤销规则。
3. **客户端接入。** 按上述用例验收笔记并发编辑与删除；验证唯一链接与标签、文件夹父子关系与级联、后台恢复、账号切换、真机和页面刷新。SDK 管理数据库同步，应用负责触发时机、状态和领域规则。若需长期维护原生 SDK 分支或重写协议，应重新评估收益。
4. **显式迁移与退役。** 先在隔离副本转换字段，用现有 codec 解码 Zstd，完整保留 Markdown、纯文本、解析结果、想法、UTF-16 锚点、阅读位置和关联。按数量、摘要和引用核对，保护本机未上传修改。正式停写、迁移和回滚另行确认；回滚要保全切换后新增内容。验收后再退役旧回执／水位、历史、快照与内容 SSE，不长期双写。

现有契约：[Flutter 字段对照](api-library-sync-fields.md) · [设备与会话规则](api-device-management.md) · [当前进度](remaining-work.md)。
