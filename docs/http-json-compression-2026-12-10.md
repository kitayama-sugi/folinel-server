# 普通 API JSON 的 HTTP gzip 压缩（2026-12-10）

## 目标、边界与依赖核对

本步只降低普通 JSON API 的公网传输量。数据库正文 Zstd 压缩仍按原配置运行，HTTP 解压后的请求／响应 JSON、鉴权、权限、错误模型与 OpenAPI 均不变。不升级内存、CPU、带宽或 Caddy，不修改 API／Flutter／管理网页代码，不新增依赖、业务路由或数据库迁移。

2026-12-10 核对服务器现有 Caddy **2.6.2** 的官方 `encode`／gzip 实现：已有请求匹配器、响应 Content-Type 匹配、编码协商、长度下界、`Content-Encoding` 与 `Vary`，满足本步行为，不需要给 Elysia／Bun 加压缩中间件。gzip 沿用该版本默认级别 5；客户端不声明支持时不压缩。代理层处理与项目 Node.js 开发工具版本无关。

官方依据：

- [Caddy encode](https://caddyserver.com/docs/caddyfile/directives/encode) 与 [命令行校验／重载](https://caddyserver.com/docs/command-line)。
- [Caddy 2.6.2 encode 实现](https://github.com/caddyserver/caddy/blob/v2.6.2/modules/caddyhttp/encode/encode.go)及[gzip 实现](https://github.com/caddyserver/caddy/blob/v2.6.2/modules/caddyhttp/encode/gzip/gzip.go)，已按安装版本核对，不只依赖新版文档。
- [Dart HttpClient.autoUncompress](https://api.dart.dev/dart-io/HttpClient/autoUncompress.html)：默认解压 gzip；使用其他自定义 HTTP 客户端时仍须核对其编码协商和自动解压，不把压缩后的原始字节直接当 JSON。

## 生效行为与请求流程

服务器 `/etc/caddy/Caddyfile` 的 `whispera.ink` 站点增加：

```caddyfile
@apiJson {
    path /api/*
    not path /api/v1/account/sync-notifications/stream
}
encode @apiJson gzip {
    minimum_length 512
    match {
        header Content-Type application/json*
    }
}
```

原 `reverse_proxy 127.0.0.1:8787` 不变，其他站点不变。

请求流程：客户端声明 `Accept-Encoding: gzip` → Caddy 转发 API → API 按原契约生成 JSON → 请求路径、响应类型与正文长度匹配时由 Caddy gzip 编码 → 客户端解压得到原 JSON。

- 仅 `/api/*`、`Content-Type: application/json*` 且正文**超过 512 字节**的响应压缩；包含带 charset 的 JSON。512 字节不压缩，513 字节开始匹配。
- 成功编码返回 `Content-Encoding: gzip` 和包含 `Accept-Encoding` 的 `Vary`。
- `identity`、仅支持 `br`、`gzip;q=0`、小 JSON、非 JSON、非 API 路径保持原样。
- `/api/v1/account/sync-notifications/stream` 路径显式排除，包含其错误 JSON；其他 SSE 也因 `text/event-stream` 不匹配 JSON 而保持原样，不增加压缩等待。
- 不新增访问日志，不记录 Bearer、Cookie 或正文。没有使用真实账号凭据进行验证。

## 验证结果

### 同版本临时回环实例：12 项全部通过

从候选 Caddyfile 生成实际适配后的 API 路由，保留请求匹配器／响应匹配器／编码器，只将临时实例的监听与上游改为服务器回环地址，关闭其管理入口。不修改正式 API 上游、不向公网暴露测试接口。

1. 普通 JSON gzip、解压后逐字节一致、`Vary` 正确。
2. `identity` 协商保持原字节。
3. 只接受 `br` 保持原字节。
4. `gzip;q=0` 保持原字节。
5. 小 JSON 不压缩。
6. 非 JSON 不压缩。
7. 512 字节 JSON 不压缩。
8. 513 字节 JSON gzip 且解压一致。
9. 非 API 路径不压缩。
10. 已知 SSE 路径的大错误 JSON 也不压缩。
11. 已知 SSE 路径即时输出、不压缩、保留禁用缓冲头。
12. 其他 SSE 路径因 MIME 排除，同样即时输出。

两项 SSE 首事件约 **44.06 ms／4.18 ms** 到达，均早于上游 800 ms 后发送的第二事件，证明本次测试没有等到后续事件或流结束才输出。它是回环合成流验证，不是使用真实 Bearer 的生产账号 SSE 订阅测试。

文章样本从正式 SQLite 以只读方式读取，解压与包裹为 `{ data: { body } }` 后只在服务器内存中交给临时上游；不写入测试文件或日志。该次样本：

| 项目 | 字节数 |
| --- | ---: |
| 原始详情 JSON 样本 | 173,622 |
| 同版本 Caddy gzip 后 | 78,212 |
| 减少 | 54.95% |

这不是完整生产鉴权响应的外网传输实测，也不是压缩比例对所有文章的保证。正式运行配置与上述候选配置一致，具体完整响应比例仍由内容和客户端协商决定。

### 正式配置部署

北京时间 **2026-12-10 10:15:54** 完成：

- 部署前确认正在运行的 Caddy 配置与磁盘文件一致，原配置摘要与已测试基线一致。
- 保存原配置及运行配置，原子替换 Caddyfile；再次 `caddy validate` 后只执行 `systemctl reload caddy`。
- 重载后运行配置与实际 Caddyfile 完全一致；Caddy、API 均 active，PID 均未改变，没有重启 API 或 Caddy 进程。
- 正式 HTTPS `/health` 在 `identity`／`gzip` 下均为 200、JSON 字节不变；小响应未压缩。
- 正式 HTTPS 未登录 SSE 为原 401，正文不变，没有 `Content-Encoding`。
- 部署脚本配置了失败自动恢复原文件并重载；本次没有触发回滚。
- 本步没有主动写入业务数据库、创建账号或会话；正常服务自动维护继续运行。

开发机通过真实公网 HTTPS 再次验证 `/health` 的 `identity`／`gzip` 请求均为 200，未登录 SSE 为原 401 且不压缩，TLS 证书校验保持开启。

本地 `bun run typecheck`、`bun run lint` 全部通过；`bun run test` 完整 API 回归 **47 个文件／1349 项全部通过**。本步未改 API 逻辑，不重新生成 OpenAPI，不触碰工作区其他未提交的业务改动。

## 配置回滚与维护

本次原配置保存在服务器 root 专用目录：

```text
/etc/caddy/folinel-config-backups/20261210T021554Z-http-json-gzip/
```

目录权限 0700、配置与结果文件 0600，包含 `Caddyfile`、`live-config.json`、预检及部署结果。不包含数据库、账号凭据或文章正文。

若需要撤销**本次**变更，先确认此后没有其他 Caddy 配置改动，再执行：

```bash
install -m 0644 -o root -g root \
  /etc/caddy/folinel-config-backups/20261210T021554Z-http-json-gzip/Caddyfile \
  /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

本轮临时代理、上游、监听端口和测试目录完成后清理；保留上面的配置回滚副本。新增或调整 SSE 路由时仍应维持 JSON-only 条件，并单独验证即时输出。

## 剩余与待确认

本步已经完成普通 JSON gzip 和现有 SSE 排除。大内容库性能、长期并发、固定带宽下的客户端首次全量同步、Flutter 实际 HTTP 客户端验收仍需独立测试。启用 gzip 不意味着 3 Mbps 已通过多人全文同步容量验证，也不授权继续升级硬件或实施其他模块。
