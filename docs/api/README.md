# API 契约与客户端接入

本人内容库使用 `/api/v1/account/library`。写操作统一提交到 `/mutations`，新设备读取 `/snapshot`，收到 SSE 或重连后从 `/changes` 追赶。请求字段、详情路由和并发示例见[内容库契约](../api-library.md)。


[openapi.json](openapi.json) 是 `bun run api:generate` 在本地生成的契约文件。在线运行时的交互文档由 Elysia 官方 OpenAPI 插件提供，通过 `API_DOCS_ENABLED=true` 启用；开启后页面为 `/docs`，JSON 为 `/docs/json`，默认关闭。文档同时包含项目接口和当前开放的 Better Auth 原生认证接口。

Models 区域保留 OpenAPI 的模型名和 JSON 字段名，并使用中文说明模型与字段的用途。`Account` 和 `Verification` 描述的是服务端存储模型。

## 项目业务接口设计约定

- 管理接口保持 `/api/admin/v1` 前缀；路径只划分入口，不能代替服务端鉴权。
- 路径优先使用资源名，集合使用复数，小写单词以 `-` 连接；本次保留 `blocked-email-domains`，不为了缩短而使用含义不明的缩写，也不机械照搬数据库表名。
- 用 HTTP 方法表达操作，GET 不修改业务数据；只实现已确认需要的方法，不自动补齐整套 CRUD。
- 资源标识放在路径，筛选和分页使用查询参数，新增内容使用 JSON；凭据仅通过认证请求或认证头传递，不放进 URL。
- 项目成功响应使用 `{ data: ... }`，错误使用 `{ error: { code, message } }`，配合对应 HTTP 状态码。Better Auth 原生接口继续遵循库契约，不强行改名或包装。
- 每个业务接口同步维护 OpenAPI，测试成功、失败和不可绕过的权限限制。命名是项目约定，不是 HTTP 或 OpenAPI 强制的唯一格式。

## 存活检查

`GET /health` 无需登录，返回 HTTP 200：

```json
{ "data": { "status": "ok" } }
```

本地地址为 `http://127.0.0.1:8787/health`。它只表示 API 进程能处理请求，不代表数据库或 SMTP 可用。

## 通用错误

项目 JSON 请求无法解析时返回 400，请求参数不符合 schema 时返回 422：

```json
{ "error": { "code": "INVALID_JSON", "message": "请求正文不是有效的 JSON。" } }
```

```json
{ "error": { "code": "INVALID_REQUEST", "message": "请求参数无效。" } }
```

未知路径／未注册方法返回 404：

```json
{ "error": { "code": "NOT_FOUND", "message": "接口不存在。" } }
```

响应校验失败或未知异常返回 500，不误报为客户端参数错误：

```json
{ "error": { "code": "INTERNAL_SERVER_ERROR", "message": "服务暂时不可用，请稍后重试。" } }
```

不回显异常原文、堆栈、路径、查询参数或请求正文。

## 邮箱注册与会话

1. `POST /api/v1/auth/register` 提交 `{ email, password }`（密码 8–128 字符），申请阶段只校验并丢弃密码，不创建用户或会话。SMTP 接受且事务提交后返回 `{ data: { expiresAt, resendAfter: 60 } }`。
2. 客户端只在内存暂存初始密码。`POST /api/v1/auth/verify-registration` 提交 `{ email, otp, password }`，OTP 为六位 ASCII 数字字符串。只有验证、密码保存、会话及 `user.registered` 审计在同一事务提交后，才返回 `{ data: { token, user: { id, email, emailVerified: true, role: "user" } } }`；`data.token` 与官方 `set-auth-token` 响应头一致，后续使用 `Authorization: Bearer <token>`。不返回 Cookie，不要求再次输入密码登录。
3. `POST /api/v1/auth/resend` 只提交 `{ email }`，沿用申请的资格、域名规则和响应；同邮箱轮换验证码，失败恢复旧记录。完成后清除客户端暂存的密码，不写本地缓存或日志。

注册申请、重发和确认均检查[禁用邮箱域名](../api-registration-domains.md)。已验证账号为 409 `EMAIL_ALREADY_REGISTERED`，不会覆盖密码；该错误会透露邮箱已注册，不返回账号资料。存量未验证普通账号在邮箱证明后沿用内部 ID，清除旧凭据／会话并保存本次密码，停用或非普通账号为 403。错误码为 400，五次错误耗尽为 403，能识别的过期为 410；发码失败为脱敏 503，数据库异常为脱敏 500。每邮箱每进程 60 秒最多 3 次发码／10 次确认尝试，成功发码另有数据库 60 秒间隔，429 带整数秒 `Retry-After`；所有响应不缓存。 [完整行为、限制与测试](../api-registration-password.md)

注册不使用 `registrationId` 或 `requestId`。旧客户端必须改用项目确认接口并提交暂存密码；原生 `/api/auth/email-otp/verify-email`、注册、OTP 登录及设置／重置密码均关闭，不能绕过新流程。找回密码改用下面的项目申请／确认接口，本步不修改客户端代码。

Better Auth 原生路由遵循配置后的库契约，不包装为项目 `{ data: ... }` 响应。OpenAPI 只列出当前白名单开放的三个原生路由：邮箱密码登录、获取会话和退出。原生登录正文中的 `token` 是会话原始值，Bearer 客户端仍使用响应头 `set-auth-token` 的签名值，不混用二者。原生用户输出及公开 User 模型隐藏 `banReason`，停用只允许手动恢复；理由仅获准管理详情披露。

当前部署与显式迁移命令见[运行手册](../../README.md)。

### 登录设备绑定与数量限制

密码登录及注册确认均可带可选 `X-Device-Token`；新安装省略，成功提交后仅在 `Set-Device-Token` 响应头发布安装凭据，客户端按内部 user ID 安全保存供下次重登复用。原 Bearer 用法与注册成功体保持；不能把公开设备 ID、Cookie、角色、IP 或 User-Agent 当作该凭据。

免费最多 1 台，有效 Pro／Lifetime 不限；Max 暂不纳入设备权益，保留原会员实现和数据。超限新设备为 409 `DEVICE_LIMIT_REACHED`，不自动挤掉旧设备；同设备正确密码重登只保留新会话。错误设备秘密为 403 `DEVICE_CREDENTIAL_INVALID`，密码登录仍使用原生错误体，注册使用项目错误体。旧未绑定会话需重登；Pro 到期后的认证检查保留最近登录 1 台，其余撤销，续费不复活旧 Bearer。

三角色无额度豁免。前置设备检查独立于原角色／目标和只读业务快照；正常有效状态不改数据，到期／旧会话过渡可能撤销会话并原子审计。业务请求不需要另带设备秘密。新增 `0007`／`0008` 必须显式迁移，部署前需安排客户端保存请求／响应头；本步不改客户端，不提供硬件身份保证。 [流程、边界与验证](../api-device-management.md)

### 本人设备列表与按设备退出

`GET /api/v1/account/devices` 返回 `{ data: { devices: [{ id, createdAt, lastLoggedInAt, isCurrent }] } }`。三角色只用有效、已绑定的原 Bearer，不要求近期登录、密码、OTP 或设备秘密。只列本人仍有有效非代登录会话的不同设备，最近成功登录时间降序／UUID 升序，无 100 条默认上限；历史／过期／未绑定和他人设备不列出，不返回会话 ID／token、设备秘密／哈希、IP／User-Agent。列表业务只读，前置到期认证独立处理。

`DELETE /api/v1/account/devices/:deviceId` 无正文，返回 `{ data: { revokedCount } }`；目标 UUID 必须属于本人且仍有效，未知／他人／无有效会话统一 `404 DEVICE_NOT_FOUND`，无效 UUID 为 422。完整撤销该设备全部会话及过期／异常残留，保留设备记录和凭据；删除、核验与成功审计同事务。可退出当前设备，旧 Bearer 的下一请求为 401，原生会话查询为空；否则原当前会话及其他设备保持不变。不发布新凭据、不修改角色／会员、不禁止以后正确密码重登。没有后台设备、改名／删除记录或批量退出入口；复用 `0007`／`0008`，没有新迁移。 [完整契约、流程与验证](../api-device-sessions.md)

## 找回密码申请发码

`POST /api/v1/auth/password-reset/request` 无需登录，正文为 `{ "email": "alice@example.com" }`。邮箱去首尾空白并转小写，要求已有账号、邮箱已验证且未停用；user／admin／super_admin 都适用，已有禁用邮箱域名不拦截。按用户选择，不存在明确返回 `404 EMAIL_NOT_REGISTERED`，未验证返回 `403 EMAIL_NOT_VERIFIED`，停用优先返回 `403 USER_BANNED`；这会公开账号状态，不是防枚举方案。

成功返回 `{ data: { expiresAt, resendAfter: 60 } }`，只表示 SMTP 已接受且官方找回用途哈希 OTP／发送间隔已提交，不修改密码、验证／停用状态或会话，也不返回 OTP、用户资料、Cookie 或 token。验证码最多十分钟有效，重发使用同一入口并轮换同用途旧记录，不使用流程 ID。每邮箱每进程 60 秒最多 3 次格式有效尝试，资格错误／投递失败也计入；成功发码另有数据库 60 秒间隔，包含 SMTP 耗时，客户端返回值保守为 60 秒。

无效 JSON 为 400，非法邮箱／正文为 422，429 带整数秒 `Retry-After`，SMTP 失败为脱敏 503，库或数据库异常为脱敏 500；响应不缓存。失败恢复旧 OTP、错误次数和间隔；SMTP 与数据库提交不是分布式事务，提交失败可能已收到不可用新码。原生申请、检查 OTP、验证、设置／重置密码和管理设置密码入口仍关闭。真实发信与客户端接入仍待单独验收。 [申请行为与验证](../api-password-reset-request.md)

### 确认重置密码

`POST /api/v1/auth/password-reset/confirm` 无需登录，正文 `{ "email": "alice@example.com", "otp": "<six-digit-code>", "password": "<新密码>" }`。邮箱 trim／小写，OTP 必须六位 ASCII 数字，密码 8–128 字符，不 trim 或改大小写；不接受流程 ID、客户端目标、角色或撤销策略。三角色都在事务内重新检查已有、已验证且未停用，已有禁用域名不拦截，明确账号状态错误规则与申请一致。

成功返回 `{ data: { reset: true } }`，密码、OTP 消费、全部旧会话撤销和 `user.password_reset` 审计同事务提交。不自动登录或返回 Cookie／token；之后用新密码登录。用户 ID、邮箱、资料、角色、验证及停用状态不变，其它用途 OTP 和申请发送间隔不变。公开密码登录与重置共享用户锁，避免在途旧密码补建遗漏会话。

错误或已用 OTP 为 `400 INVALID_VERIFICATION_CODE`，过期为 `410 PASSWORD_RESET_CODE_EXPIRED`；第五次错误持久保存并返回 `403 PASSWORD_RESET_ATTEMPTS_EXCEEDED`，之后正确码也不能继续，必须重新申请。新旧等效仅在有效码证明后返回 `409 PASSWORD_UNCHANGED`，全部回滚，同码可提交不同密码；无可重置凭据为 `409 PASSWORD_NOT_SET`。格式无效 422，每邮箱每进程 60 秒最多 10 次格式有效确认，429 带整数秒 Retry-After。库、数据库及保存／撤销／审计异常脱敏 500；明确失败全部回滚，COMMIT 确认断线仍可能结果不确定。不取消已经在执行的业务请求。所有响应不缓存。 [确认规则、能力缺口与验证](../api-password-reset-confirm.md)

## 当前账号申请更换邮箱

`POST /api/v1/account/email-change/request` 使用 Bearer，正文仅为 `{ "newEmail": "new@example.com" }`。要求当前邮箱已验证、账号未停用、非代登录且会话创建未满 15 分钟；旧会话返回 `403 SESSION_NOT_FRESH`，需重新登录。新邮箱去除首尾空白并转小写，命中禁用域名／子域名返回 403，与原邮箱相同或已被占用返回 409，不发码。

成功响应为 `{ data: { newEmail, expiresAt } }`，只表示 SMTP 已接受邮件并提交 OTP、发送间隔和审计，**原邮箱尚未更换**，内部用户 ID、角色、密码和会话保持不变。不返回申请 ID；验证码最多 10 分钟有效，同目标重发轮换 OTP，不同目标的未过期 OTP 各自有效。发码生成阶段至少间隔 60 秒，包含 SMTP 耗时；单进程每用户 60 秒最多 3 次符合资格的尝试，失败也计入。429 带整数秒 `Retry-After`，SMTP 失败返回脱敏 503 并恢复旧 OTP／间隔，数据库或库异常返回 500；响应不缓存。

申请不预留目标邮箱；确认按官方的当前内部用户 ID、新邮箱及 OTP 关联，重新检查规则与占用，不要求只确认最新申请。内存限流只覆盖单进程，真实 SMTP 投递尚未验证。原生申请、更换邮箱及原生管理更新用户入口继续关闭。 [申请流程、边界与验证](../api-email-change.md)

### 验证并确认

`POST /api/v1/account/email-change/confirm` 使用当前 Bearer，正文为 `{ "newEmail": "new@example.com", "otp": "<six-digit-code>" }`；新邮箱去空白并转小写，不接受目标用户或流程 ID。要求当前有效、已验证、未停用、非代登录且未满 15 分钟的会话；过旧时可重新登录后用同一用户确认未过期 OTP。成功返回 `{ data: { id, email, emailVerified: true } }`，只保留当前 Bearer 会话，其他会话失效，内部 ID、角色和密码不变。

无效、已消费或不存在的 OTP 为 400；目标与当前邮箱相同／被占用为 409，库明确报告过期为 410。普通错误 OTP 保存官方计数，第五次错误返回 403 并拒绝继续验证；符合资格的确认尝试每用户每进程 60 秒最多 10 次，429 带 `Retry-After`。发送间隔不因确认而改变，不维护申请终态；邮箱、OTP 消费、其他会话撤销和审计原子提交，数据库异常为脱敏 500 并回滚。原生确认与撤销入口仍关闭。

当前客户端可用成功响应直接更新本地邮箱；需要服务端资料时主动调用 `GET /api/auth/get-session`。其他设备下次查会话为库契约的 200 空结果，访问受保护项目接口为 401；没有自动推送、定时刷新或管理界面接入。 [确认契约与测试](../api-email-change-confirm.md)

## 已登录修改自己的密码

`PATCH /api/v1/account/password` 使用当前 Bearer，正文 `{ "currentPassword": "<当前密码>", "newPassword": "<新密码>" }`；当前密码 1–128、新密码 8–128 字符，保留原始字符。三角色都要求邮箱已验证、未停用且非代登录，不要求近期登录或邮件验证码；只修改当前账号，客户端用户 ID、角色和撤销选项不影响目标／策略，已有禁用域名不拦截。

成功为 `{ data: { changed: true } }`，原 Bearer 不变，所有其它会话撤销，不返回 Cookie、新 token 或用户资料。密码、撤销与 user.password_changed 审计原子提交；公开密码登录先取得同一用户锁，再由库验证密码／建会话，避免在途旧密码登录在撤销后补建会话。原生登录成功／错误契约不变，原生改密码／设置密码和管理员代设密码仍关闭。

错误当前密码为 `400 INVALID_CURRENT_PASSWORD`，新旧密码仍等效为 `409 PASSWORD_UNCHANGED`，没有密码凭据为 `409 PASSWORD_NOT_SET`；格式无效 422，无效会话 401，停用／代登录或未验证为 403。每用户每进程每 60 秒最多 5 次符合资格且格式有效的尝试，429 带 Retry-After；库、保存、撤销或审计异常为脱敏 500。所有响应不缓存，提交明确失败恢复旧密码和会话；提交确认断线仍可能结果不确定，不取消已在执行的业务请求。匿名找回确认见上文，不能与保留原 Bearer 的已登录改密码混淆。 [完整契约、流程与验证](../api-password-change.md)

## 本人会话列表与撤销

`GET /api/v1/account/sessions` 返回 `{ data: { sessions: [{ id, createdAt, expiresAt, isCurrent, ipAddress, userAgent }] } }`。三角色有效 Bearer 即可，禁止停用／代登录，不要求近期登录、密码或邮件验证码；只列全部未过期会话，固定创建时间降序／ID 升序，不受 100 条默认上限限制，列表业务本身不刷新或删除记录，不返回 token。前置设备认证可能处理旧未绑定或会员到期的超额会话，见上文。

`DELETE /api/v1/account/sessions/:sessionId` 撤销自己的一条有效会话，也可撤销当前；跨用户、不存在或过期统一 `404 SESSION_NOT_FOUND`，撤销当前后后续项目请求 401。`POST /api/v1/account/sessions/revoke-others` 无正文，保留当前原 Bearer，清理所有其它会话包括过期残留。成功为 `{ data: { revokedCount } }`，零条幂等成功不重复写审计；撤销与审计同事务，不返回 Cookie／新 token。IP／User-Agent 不作为可靠设备身份。 [完整契约与验证](../api-session-management.md)

## 本人跨设备同步通知

`POST /api/v1/account/sync-notifications` 使用有效、已绑定的原 Bearer，无正文。单独发布版本信号时返回 `{ data: { version: "1", changedAt: "..." } }`；同账号设备共享一行最新状态，每次提交增加 1，重试可以产生新信号，不记录对象历史或传输正文。

`GET /api/v1/account/sync-notifications?afterVersion=0` 返回 `{ data: { version: "12", changedAt: "...", hasChanges: true } }`，比较本地**已完成实际同步**的位置，省略按 `0`。初始无上报为 `"0"`／`null`／`false`；版本是 `0–9223372036854775807` 规范十进制字符串，JavaScript 不转 number，Flutter 不经浮点数解析。小于最新值为 true，等于为 false，合法超前为 `409 SYNC_NOTIFICATION_VERSION_AHEAD`；格式／正文无效为 422，重复 afterVersion 也拒绝。

三角色只用本人会话，不要求近期登录、密码、OTP 或额外设备秘密；Cookie、客户端 userId／deviceId／角色不能选择目标。通知业务不改变身份、会话、设备或会员，前置认证仍执行已有设备到期规则。每进程每设备／本账号 60 秒最多发布 30／60 次、查询 120／600 次；429 带整数秒 Retry-After，响应不缓存、无凭据。SQLite 迁移由维护命令显式应用。

内容库提交会自动发布版本信号。客户端从自己的游标拉取服务器变更，合并并保存到本地后更新游标。[内容库契约](../api-library.md) · [持久版本契约](../api-sync-notifications.md)

### SSE 实时信号

`GET /api/v1/account/sync-notifications/stream?afterVersion=0` 使用原有效、已绑定的本人 Bearer，无正文。可选 `Last-Event-ID` 与 query 都须为规范十进制版本字符串，显式 query 优先；合法超前 409。连接／重连总发送最新状态，即使等于输入位置，初始仍为 `"0"`／null。

200 为 `text/event-stream; charset=utf-8`，带 `Cache-Control:no-store` 和 `X-Accel-Buffering:no`。`sync-notification` 的 id 等于版本，data 为 `{ data: { version, changedAt } }`；允许合并中间信号。五秒心跳无 id，十秒持续资格／状态检查，失效或故障可发送固定 `sync-error` 后关闭；已输出／缓冲的信号无法收回。开流前仍用项目 JSON 的 401／403／409／422／429／503，未知错误脱敏 500，429 带整数秒 Retry-After。

每个 app 通过进程内信号共享提交后的唤醒，连接从 SQLite 读取持久版本。每进程每设备／账号开流 6／30 次每分钟，活动 2／16／256（设备／账号／app）条，超额不挤掉旧流或撤销设备。30 秒无下游需求或单次 30 分钟结束，可限流重连。客户端不能把 SSE id 自动确认当作本地已完成同步；默认浏览器 EventSource 不能任意设置 Authorization，不改用 URL token／Cookie，实际客户端、跨域和代理另行验证。 [完整实时契约、代码与测试](../api-sync-notification-stream.md)

## 管理接口

会员相关七项接口见下文[会员与兑换码](#会员与兑换码)，与账号角色和原十一字段用户详情分开。

`GET /api/admin/v1/me` 通过 Bearer 会话返回当前管理账号的用户 ID 和角色。未登录返回 `401 UNAUTHORIZED`，没有管理权限返回 `403 FORBIDDEN`。 [管理接口鉴权](../api-admin-access.md)

`GET /api/admin/v1/users?limit=20&offset=0` 管理员仅查询普通目标，超管可只读查询三角色（包括自己／其它超管），可查询停用及未验证账号。返回 `{ data: { users: [{ id, email, role, emailVerified, banned }], total, limit, offset } }`，保留五字段、ID 升序、默认 20／最多 100 和 offset 0–1,000,000；本页和 total 同一只读快照，权限范围同时约束两者，未命中为 200 空列表。

可选 `email` 继续完整邮箱精确匹配、trim／小写；新增 `role`（三角色之一）、`emailVerified`／`banned`（仅字符串 true／false）、`createdFrom`／`createdTo`（带时区 ISO 8601，含边界）和 `keyword`（trim 后非空，最多 100）。条件同时满足，关键词内部为姓名 OR 邮箱、不区分大小写的字面包含；`%`／`_`／反斜杠不是通配符。管理员显式筛选 admin／super_admin 为 403；非法值或时间范围为 422，不回退全量。查询失败脱敏 500，不伪装空列表；不支持任意字段、操作符、排序或原生用户查询。 [完整行为与验证](../api-user-management.md)

Web 使用 URLSearchParams、Flutter 使用 Uri 的 queryParameters 构造邮箱条件，尤其 `+tag` 不要直接拼到 URL 中；加号、下划线、引号按合法邮箱的字面值匹配，`%` 沿用现有邮箱格式规则拒绝。不传 email 时保留原列表契约，不新增表、迁移或管理界面。

`GET /api/admin/v1/users/:userId` 为只读详情，返回原五字段及 `name`、`image`、`createdAt`、`updatedAt`、`banReason`、`banExpires`，固定十一字段。管理员仅普通目标，超管保持三角色只读；越权 403、不存在 404，不返回凭据／正文或提供编辑／删除。

`PATCH /api/admin/v1/users/:userId/status`：停用提交 `{ banned: true, reason }`，恢复提交 `{ banned: false }`；理由 1–500 字符，trim 后非空。成功 `{ data: { id, banned } }`，禁止自己或任何超管，管理员仅普通目标、超管可普通／管理员；只手动恢复，不接受到期选项。状态、全部会话清理和成功审计同事务，恢复不改变密码／角色／验证状态，也不复活旧 Bearer。重复状态为 409 `USER_ALREADY_BANNED`／`USER_NOT_BANNED`，目标不存在 404。 [详情、停用／恢复与失败恢复](../api-user-management.md)

`GET`／`DELETE /api/admin/v1/users/:userId/sessions` 分别查询有效会话／清空全部会话；`DELETE /api/admin/v1/users/:userId/sessions/:sessionId` 撤销目标的一条有效会话。管理员仅普通目标、超管仅普通／管理员，自己及超管使用本人接口；服务在事务中重查当前权限及目标，会话 ID 必须属于路径用户。列表沿用本人六字段，isCurrent 为 false，不返回 token；停用目标为空。撤销成功返回 `{ data: { revokedCount } }`，与审计原子提交，零条清空幂等成功，不改变账号或密码。 [完整会话契约](../api-session-management.md)

`GET /api/admin/v1/blocked-email-domains` 仅允许超级管理员查询当前禁用邮箱域名，返回 `{ data: [{ domain }] }`，按域名升序排列；没有规则时 `data` 为空数组。未登录返回 401，普通用户和管理员返回 403，查询失败返回通用 500。每次请求从数据库读取，响应不缓存。 [查询行为](../api-registration-domains.md#管理端只读查询)

`POST /api/admin/v1/blocked-email-domains` 仅允许超级管理员新增规则，正文为 `{ "domain": "example.com" }`，成功返回 `201 { data: { domain } }`。域名自动规范化，重复返回 409；规则和成功审计在同一 PostgreSQL 事务中提交，审计失败则回滚规则。未登录返回 401，无权限返回 403，无效 JSON 返回 400，无效请求或域名返回 422，数据库失败返回通用 500。 [新增行为、迁移与验证](../api-registration-domains.md#管理端新增禁用规则)

`DELETE /api/admin/v1/blocked-email-domains/:domain` 仅允许超级管理员删除精确匹配的规则，无请求正文，域名路径段只编码一次。成功返回 `200 { data: { domain } }`；不存在或重复删除返回 `404 EMAIL_DOMAIN_NOT_BLOCKED`，不重复记审计。删除和成功审计同事务提交，审计失败恢复规则；单独配置的子域名规则及历史审计保留。未登录返回 401，无权限返回 403，无效路径域名返回 422，数据库失败返回通用 500。不开放集合／批量删除。 [删除行为与验证](../api-registration-domains.md#管理端删除禁用规则)

`PATCH /api/admin/v1/users/:userId/role` 仅允许超级管理员任免管理员，正文角色只接受字符串 `admin`／`user`，成功返回 `200 { data: { id, role } }`。`admin` 将已验证邮箱、未停用的普通用户任命为管理员；`user` 将当前管理员撤为普通用户，允许停用／未验证目标，但不恢复账号状态。目标使用内部用户 ID，不能操作自己或任何超级管理员。复用 Better Auth 官方角色 API，与成功审计同事务提交；审计失败回滚角色。未登录返回 401，无权限或受保护目标返回 403，不存在返回 404，任命冲突或撤销时目标已不是管理员（`USER_NOT_ADMIN`）返回 409，无效 JSON／参数分别返回 400／422，未知失败返回通用 500。撤销后新发起的管理请求按当前角色拒绝，普通会话不强制退出。目标 ID 可从上面的用户列表取得；列表不是角色设置或会员开通入口。 [任命规则](../api-admin-appointment.md) · [撤销规则与验证](../api-admin-revocation.md)

## 会员与兑换码

所有入口使用 Bearer，成功 `{ data: ... }`，响应不缓存、不返回会话凭据。方案固定 `pro`／`max`／`lifetime`，与角色独立，不能按等级大小推导全部权益。

| 方法与路径 | 权限与行为 |
| --- | --- |
| `GET /api/v1/account/memberships` | 已验证、未停用、非代登录的本人只读。 |
| `POST /api/v1/account/memberships/redeem` | 三角色仅本人，正文 `{ code }`，不使用客户端目标／方案／额度。 |
| `GET /api/admin/v1/users/:userId/memberships` | 管理员仅普通目标；超管只读三角色。 |
| `POST /api/admin/v1/redemption-codes` | 仅超管批量生成 1–100 张码；201 返回批次 ID 和 `[{ id, code }]`。 |
| `GET /api/admin/v1/redemption-codes` | 仅超管，默认 limit=20／offset=0，上限 100／1000000；plan／status／batchId 组合筛选。 |
| `GET /api/admin/v1/redemption-codes/:codeId` | 仅超管按 UUID 记录 ID 只读，不使用完整秘密作为 URL。 |
| `PATCH /api/admin/v1/redemption-codes/:codeId/status` | 仅超管，正文 `{ disabled: true, reason }`；只停用未用码，重复幂等，不覆盖原原因。 |

会员返回 `{ userId, memberships: [{ plan, active, expiresAt }], giftedPoints }`，固定 pro／max／lifetime 三项；无记录为 false／null，买断为 true／null。Pro／Max 独立期限，续同类从 max(核销时刻, 原到期时间) 叠加固定 24 小时天数，过期只改变查询计算的 active。Lifetime 永久且可共存，首次赠点不过期；giftedPoints 是一次赠点总额，不是已实现 AI 扣点的钱包余额。

生成正文为 `{ plan: "pro" | "max", durationDays: 1–3650, count?: 1–100, expiresAt?: ISO日期 | null }`，或 `{ plan: "lifetime", giftPoints: 1–1000000, ... }`，时长和赠点互斥。码期限可选，指定时严格晚于当前时刻。完整码仅创建成功时返回一次，输入去首尾空白／转大写后校验，数据库只存 SHA-256 哈希和末四位；列表／详情无原文或哈希。

核销返回会员状态及 `codeId`／`replayed`。同码本人重试只读当前结果，即使码期限随后已过期也不重复加天数／赠点／审计；别人已用／未知／停用／过期统一 `409 REDEMPTION_CODE_UNAVAILABLE`。已有买断不能消费另一张买断码，返回 `409 LIFETIME_ALREADY_OWNED`。同用户行锁串行不同码，同码行锁保证全局一次核销；核销、会员、赠点、成功审计同事务提交。

创建每超管每进程 60 秒最多 3 次，核销每用户最多 10 次格式有效且符合资格尝试，失败／本人幂等也计入，429 带整数秒 Retry-After。查询业务只读同一快照，不刷新会话；前置设备认证阶段独立处理到期／旧会话。无效 JSON／参数为 400／422，资格／权限为 401／403，未知 SQL／保存／提交错误为脱敏 500；确认提交断线可能结果不确定，核销可用同码本人幂等重试。不开放人工改会员／点数、代核销、恢复／删除或审计修改，不实现支付／同步／AI 消费。会员迁移 `0005`／`0006` 及设备迁移 `0007`／`0008` 必须显式应用，启动 API 不会迁移。 [完整接口、代码流程与验证](../api-memberships.md)
