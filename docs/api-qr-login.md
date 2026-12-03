# 手机 App 扫码登录桌面端

## 当前范围与依赖核对（2026-12-03）

本步实现 API；手机已登录账号扫码并明确批准，桌面获得同账号的独立会话。普通用户、管理员、超管均使用同一设备规则。Free 最多两台，有效 Pro 不限，原手机保持登录。客户端二维码展示、相机权限和确认页面在 Flutter 项目接入。

复用已安装 Better Auth 1.7.18 官方 deviceAuthorization 插件（MIT）：生成随机授权码、请求与账号绑定、批准／拒绝、过期、轮询节流、一次性消费及会话创建。于 2026-12-03 核对官方文档（https://www.better-auth.com/docs/plugins/device-authorization）和当前安装的 routes/schema 源码；Elysia 2.0.0-rc.3 提供边界校验，Drizzle 0.45.2/libSQL 0.18.0 使用现有串行事务队列，rate-limiter-flexible 11.5.0 提供额外入口限流。无新运行时依赖。官方源码入口：`apps/api/node_modules/better-auth/dist/plugins/device-authorization/`。

插件缺口：默认不认识项目设备额度、安装秘密、原 Bearer 复核、审计及整体事务。官方 token 路由先消费码再建会话，本项目必须在同一外层事务调用，设备额度失败或保存失败时完整回滚。原生 `/api/auth/device*` 继续关闭，只开放下列项目接口。客户端不能指定 client_id、user_id、scope、角色或目标账号。

## 接口

所有正文为 JSON，成功 `{ data: ... }`，失败 `{ error: { code, message } }`；全部 no-store。扫码用公开授权码 userCode，桌面私有 deviceCode 必须留在发起桌面的内存，不能编码进二维码、URL或日志。

| 路径（均 POST） | 请求 | 成功 data |
| --- | --- | --- |
| `/api/v1/auth/qr-login/requests` | `{}`，不需登录 | `{ deviceCode, userCode, verificationUri, expiresAt, expiresIn: 300, interval: 5 }` |
| `/api/v1/auth/qr-login/poll` | `{ deviceCode }`，可选 `X-Device-Token` | 等待 `{ status: "pending", interval: 5 }`；成功 `{ status: "authorized", token, expiresIn }`，另返回 `Set-Device-Token` |
| `/api/v1/account/qr-login/review` | `{ userCode }`，原有效绑定 Bearer | `{ userCode, clientName: "Folinel 桌面端", status, expiresAt }` |
| `/api/v1/account/qr-login/approve` | 同上，必须先 review | `{ status: "approved" }` |
| `/api/v1/account/qr-login/deny` | 同上，必须先 review | `{ status: "denied" }` |

桌面将 verificationUri 编为二维码；格式固定 `folinel://login/qr?user_code=...`，只有授权码，不含 deviceCode 或任何会话 token。客户端必须严格核对 scheme/host/path，显示双方同一个 userCode（可视觉分组）供核对；手机明确提示正在登录本人持有的 Folinel 桌面端，扫码本身不能自动批准。Deep Link 注册与相机界面不由 API 自动提供。生产请求只用 HTTPS，本地演示可用回环 HTTP。

userCode 为官方随机字母数字串（32 位），deviceCode 为官方随机字母数字串（40 位）。客户端按原样传递；不提供手工短码输入。5 分钟到期、每 5 秒轮询。review 复用官方逻辑首次将请求绑定给当前账号；其他账号不能接管，批准或拒绝后不能更改决定。确认时记录批准手机的会话 ID，领取时再次检查其有效性、验证状态、停用状态和设备绑定；手机退出、密码重置或会话撤销后不能继续领取。角色不改变本人登录资格。

领取只在事务提交后返回桌面凭据。重复领取不会再次创建会话；若提交成功但响应丢失，需要重新扫码，不缓存可再次读取的登录秘密。同设备重登需提供该账号原有 X-Device-Token；没有旧凭据按新安装计数。凭据与账号不符返回 403，可核对本机账号后重试。Free 已满返回 409，不挤掉其他设备，授权请求仍可在有效期内重试；额度在最终提交前再检查。批准过程不预留设备名额。

## 失败、资源和审计

- 400 `INVALID_JSON`；422 `INVALID_REQUEST`：正文／授权码／设备头不合法。
- 401 `UNAUTHORIZED`：手机原 Bearer 无效、未绑定或已撤销；403 `FORBIDDEN`／`EMAIL_NOT_VERIFIED`：账号不可批准。
- 404 `QR_LOGIN_INVALID`：未知、已消费或已清理的请求；410 `QR_LOGIN_EXPIRED`：尚有记录但过期。
- 403 `QR_LOGIN_CLAIMED`：已被其他账号查看绑定；403 `QR_LOGIN_DENIED`：用户拒绝；403 `QR_LOGIN_APPROVAL_INVALID`：批准手机已失效。
- 409 `QR_LOGIN_PROCESSED`：尚未 review 或已处理，不能再次批准／拒绝；409 `DEVICE_LIMIT_REACHED`：没有新设备名额。
- 403 `DEVICE_CREDENTIAL_INVALID`：桌面已有凭据不属于批准账号。
- 429 `RATE_LIMITED`，带 Retry-After：创建每进程每分钟30次、轮询入口每分钟600次、手机操作每用户每分钟30次；已知请求另由库持久记录轮询间隔，不能借服务重启跳过。额外限流是单进程全局／账号边界，不依赖客户端 X-Forwarded-For。队列仍有既有限额。
- 500 脱敏错误：数据库／保存异常，不返回 token、Cookie、授权码或内部异常。

申请入口清理过期请求，未过期请求最多1000条；无实时连接、无后台计时任务。批准／拒绝／成功登录记录 `session.qr_approved`／`session.qr_denied`／`session.qr_logged_in`，目标只用内部请求 ID；设备成功登录沿用原审计。正文、二维码内容、deviceCode、token、Cookie不进日志和审计。临时码按官方插件存储于本地 SQLite，依赖本机文件权限保护，过期后清理，不宣称哈希存储。

新增 device_code 表保存官方授权字段和批准会话关联；批准会话被删除时级联清理该请求，随后领取返回 404。官方 auth CLI 生成表基线，再由 Drizzle 生成 `0006_daffy_natasha_romanoff` 迁移，已有业务库停服后显式 `bun run --cwd apps/api db:migrate`；启动不自动迁移，不操作现有业务数据。隔离测试覆盖迁移保留、手机权限、批准／拒绝／到期／重放、设备额度、事务回滚与并发。


## 本步验证与接入状态

- 48 项扫码专项测试覆盖三角色、先查看再确认、拒绝／过期／重复／并发、手机失效、Free 限额与 Pro 到期、同安装复用和会话／审计／提交失败回滚。
- 全量 API 39 个文件／1281 项通过，零跳过；包含从 0005 显式升级并保留账号、会话、会员与文件夹的测试，以及 OpenAPI 入口／设备头／权限契约检查。
- Bun 真实 HTTP 验证注册与密码登录后，由手机批准扫码登录第二台桌面；桌面成功接收 SSE 并读取同账号变更。后台 7 组浏览器流程通过。
- 本步只改本仓库 API。相邻 Flutter 项目的二维码展示、相机扫描、深链接注册、确认／取消、过期重试与安全存储仍需客户端接入，尚未完成真机扫码验收。
- 类型检查、lint、构建、OpenAPI 生成及全文一致性通过；Drizzle 再生成无差异。
- 业务 SQLite 未迁移或写入（只读核对仍为 0 用户／4 条迁移）；本地演示与测试均使用独立临时文件。测试替身不发送真实邮件。
- 独立演示 API 已重启到本次代码并在 8787 完成真实 HTTP 扫码领取；测试会话已退出，5173 管理端继续可用于联调。演示重启后账号密码重新生成，以启动输出的本机凭据文件为准。
