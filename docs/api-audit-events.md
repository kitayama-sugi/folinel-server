# 超级管理员审计记录只读查询

## 范围与能力核对（2026-12-01）

用户已确认第一版仅实现超管分页查询与操作类型、操作者和时间范围筛选。复用现有 `audit_event`，返回记录 ID、操作者 ID、操作类型、目标标识、结果和时间；不扩张普通管理员权限，不增加详情、导出、修改／删除、客户端、完整认证日志或防篡改归档。

复用现有 Elysia `2.0.0-rc.3`、`@elysia/openapi` `2.0.0-rc.1`、Better Auth `1.7.18`、Drizzle `0.45.2`、pg 和 Zod `4.6.7`；没有新依赖。已核对 Better Auth 官方 Admin 文档的 `createAccessControl`／`userHasPermission`，PostgreSQL 官方 LIMIT 文档的唯一排序要求，及安装包的 Drizzle 事务／参数化查询和 Elysia schema 声明；Drizzle 文档页本次访问受限。继续使用 Bun `1.4.4` 和 Node.js `24.22.1`，不用 Elysia v1 插件。React／Flutter 消费公开 OpenAPI，无客户端修改。

官方库已覆盖权限、Bearer、查询构建、事务和校验；项目只补超管范围、六字段投影和分页协议。使用官方 Drizzle 命令生成查询索引迁移并审查，不手改 meta，不自动迁移业务库。

## 请求与响应

`GET /api/admin/v1/audit-events`，只接受原有效绑定 Bearer，沿用已有设备前置规则；Cookie 不能代替 Bearer。当前主体来自数据库，客户端不能指定操作者身份。新增 `auditEvent:list` 权限仅授予 `super_admin`。

| 参数 | 规则 |
| --- | --- |
| `limit` | 整数 1–100，默认 20 |
| `cursor` | 上页返回的游标，最多 256 字符；第一页省略 |
| `eventType` | 1–100 字符的操作类型，按原文精确匹配，无通配符；未知类型返回空列表 |
| `actorUserId` | 1–128 字符的操作者 ID，按原文精确匹配；未知 ID 返回空列表 |
| `createdFrom`／`createdTo` | 带时区 ISO 时间，允许秒或最多三位小数；含边界，起点不得晚于终点 |

所有筛选同时满足。重复参数、格式无效、超长值及反向时间范围返回 422。分页按 `created_at DESC, id DESC`，服务端读取 `limit + 1` 条判断下一页，不执行全表计数；返回 `{ data: { events: [...], limit, nextCursor } }`，末页 `nextCursor=null`。每条固定 `id`、`actorUserId`、`eventType`、`target`、`outcome`、`createdAt` 六字段，不连接用户凭据或返回密码、验证码、token、设备秘密、IP、User-Agent 或停用理由。

游标携带时间和 UUID，不是权限凭据；它保存 PostgreSQL 微秒精度，避免 JavaScript Date 的毫秒截断导致同一毫秒内漏页。翻页保持原筛选；新事件要从第一页刷新。每次请求独立认证并读取当前只读快照，不承诺跨页历史快照或阻止数据库管理员修改历史。

目标标识沿用已记录值：可能是用户／设备／会话／兑换码记录 ID 或邮箱域名，不是兑换码原文。outcome 如实返回存量结果；当前写入主要是成功事件，不推断失败记录或补录过去事件。

## 权限和失败

HTTP 管理边界先检查角色和官方权限；服务在 REPEATABLE READ／READ ONLY 事务内重新获取原 Bearer 并核对主体、超管角色、停用／代登录状态和权限，再查询审计。前置设备过期策略可能按既有规则撤销会话；审计查询事务本身不刷新会话、不清验证码、不写“查询审计”的新事件。

- 401：缺少／无效／过期／撤销／未绑定 Bearer。
- 403：普通用户／管理员、停用、代登录、主体变化或没有权限。
- 422：参数无效。
- 500：未知鉴权、数据库、响应异常或提交失败；固定脱敏消息。

响应使用 `Cache-Control: no-store`。不开放 POST／PATCH／DELETE 或原生绕过入口。

## 数据、迁移与验证

官方生成的 `0011_audit_event_query_indexes.sql` 新增三个 B-tree 索引：时间＋ID、操作者＋时间＋ID、操作类型＋时间＋ID。只添加索引，保留现有记录、RLS 和客户端撤权；会增加审计写入的索引维护成本。业务库由开发者显式迁移，大表需单独安排建索引窗口。

在 workspace 根目录中，开发者确认目标数据库后显式执行：

```bash
bun run --cwd apps/api db:migrate
```

命令会顺序执行该目标尚未应用的迁移，不仅是 `0011`；服务启动不会自动迁移。此步只在隔离库应用，业务库未操作。普通 CREATE INDEX 会阻挡建索引期间的并发写入，大表上线需安排窗口；本步没有替换成事务内不可用的并发建索引命令。

验证结果（2026-12-01）：

- 39 项 HTTP 契约、14 项服务事务／输入边界、29 项真实 PostgreSQL 专项，共 82 项新增测试通过。
- 完整常规测试 940 项通过；18 组独立数据库测试 812 项通过，合计 1752 项。常规命令中的 812 项按默认配置跳过，已在对应显式隔离库分别执行，不能把跳过当作通过。
- 工作区 typecheck、lint、build 通过；OpenAPI 只新增本次 GET，既有路径和公共配置全文保持一致；Drizzle 再次生成确认无新差异。
- 独立 Bun HTTP 验证通过：真实监听端口下微秒游标两页正确，管理员／普通用户 403、缺身份 401、DELETE 404 和 `no-store` 均符合契约。
- 单独迁移保留验证：先用改动前的官方迁移建库、保存三角色／旧会话／Max／微秒审计／大整数通知版本，再迁入 `0011`，全部表记录、RLS 和表权限保持一致。两万条隔离审计记录下，默认、操作者、事件类型三种查询均使用对应索引；这不是生产规模性能承诺。

回归中一条原 OpenAPI 测试仍断言审计入口不存在，已更新为只允许 GET。设备 HTTP 测试首次被临时执行器的空环境变量误选数据库而拒绝启动；清除该空测试变量并禁止子进程加载环境文件后，原 43 项设备测试全部通过，未修改设备业务或测试源码。

## 请求流程与运行示例

`admin/index.ts` 挂载审计子路由 → 设备／管理鉴权 → `audit/index.ts` 核对超管权限及重复参数 → `audit/service.ts` 校验输入、创建只读事务并再次鉴权 → SQL 投影六字段并生成下一页游标 → 返回统一成功结构。服务只接收明确参数，不传整个 Elysia context。

```http
GET /api/admin/v1/audit-events?limit=20&eventType=user.banned&createdFrom=2026-12-01T00%3A00%3A00Z
Authorization: Bearer <当前超管的有效已绑定会话>
```

```json
{
  "data": {
    "events": [
      {
        "id": "00000000-0000-4000-8000-000000000001",
        "actorUserId": "operator-user-id",
        "eventType": "user.banned",
        "target": "target-user-id",
        "outcome": "success",
        "createdAt": "2026-12-01T00:00:00.123456Z"
      }
    ],
    "limit": 20,
    "nextCursor": null
  }
}
```

示例 ID 仅用于说明格式；`actorUserId` 查询参数筛选原记录操作者，不能指定当前登录身份。返回非空 `nextCursor` 时以相同筛选和该游标读取下一页；API 不返回 `total`。

所属审计模块本步完成只读查询。业务库迁移、管理界面接入和真实环境验收待独立安排；完整认证审计、导出与归档需另行确认，备份仍暂缓。本步不接入这些后续功能。

状态：2026-12-01 本步完成并停止。使用临时 PostgreSQL 18.7，十八个测试库及一个迁移验证库的记录／临时对象／连接均已检查清空，十九个隔离库和临时客户端角色已移除，自建 PostgreSQL 与 HTTP 服务已停止。无新依赖、客户端修改、业务库操作、真实发信或云资源操作。
