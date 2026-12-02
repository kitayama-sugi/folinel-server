# 开发文档

当前全部 API 已切换 SQLite；运行／初始化方式和本轮验证以 [SQLite 全量迁移](api-sqlite-complete.md) 为准。其余步骤文档保留历史测试记录，旧 PostgreSQL 迁移不再用于当前运行时。

- [OpenAPI 契约与 Flutter/React 接入](api/README.md)
- [API 目录与领域边界](api-architecture.md)
- [个人内容库写入、首次同步与断线补拉](api-library.md)
- [本人文件夹 API 与已有 SQLite 库升级](api-library-folders.md)
- [内容库同步字段与行为设计（依据 Flutter 现有模型）](api-library-sync-fields.md)
- [SQLite 全量迁移与当前运行方式](api-sqlite-complete.md)
- [SQLite 前期分步迁移记录](api-sqlite-migration.md)
- [SQLite 写事务排队、取消、连接恢复与关闭](api-sqlite-transactions.md)
- [SQLite 认证依赖的业务表、约束与迁移验证](api-sqlite-business-schema.md)
- [SQLite 注册申请／重发／确认、设备绑定与审计验证](api-sqlite-registration.md)
- [超级管理员审计记录只读查询](api-audit-events.md)
- [OpenAPI 文档配置拆分](api-openapi-refactor.md)
- [统一错误响应模型与同步文档修正](api-error-model-refactor.md)
- [普通数据库连接池故障与超时保护](api-database-pool.md)
- [Better Auth 数据库会话基础](api-auth-foundation.md)
- [无流程 ID 的注册密码归属与确认](api-registration-password.md)
- [找回密码申请发码](api-password-reset-request.md)
- [找回密码确认重置与全部退出](api-password-reset-confirm.md)
- [已登录修改自己的密码](api-password-change.md)
- [用户停用／恢复、只读详情与组合筛选](api-user-management.md)
- [本人及后台会话列表／主动撤销](api-session-management.md)
- [会员、兑换码与买断一次赠点](api-memberships.md)
- [设备管理与登录设备数限制（登录绑定／限额）](api-device-management.md)
- [本人设备列表与按设备退出（已完成，客户端待接入）](api-device-sessions.md)
- [跨设备同步通知（持久版本已完成，客户端待接入）](api-sync-notifications.md)
- [同步通知 SSE 实时通道（服务端已完成，客户端／真实代理待接入）](api-sync-notification-stream.md)
- [注册邮箱域名限制与管理配置](api-registration-domains.md)
- [管理接口鉴权](api-admin-access.md)
- [超级管理员任命管理员](api-admin-appointment.md)
- [超级管理员撤销管理员](api-admin-revocation.md)
- [超级管理员分页查询用户与邮箱精确匹配](api-admin-users.md)
- [申请更换自己的邮箱](api-email-change.md)
- [验证并确认更换邮箱](api-email-change-confirm.md)
- [首个超级管理员初始化](admin-bootstrap.md)
- [后端开发规范](development.md)
- [大模块进度、剩余功能与后续工作](remaining-work.md)

当前 API 运行在 Bun 上，提供 `/health`、邮箱验证码注册和 Better Auth Bearer 会话，以及基于数据库角色的管理模块。域名配置、管理员任免仍仅超管；用户列表／详情、停用／恢复和后台会话管理已落地，管理员仅普通目标。列表保留五字段与完整邮箱精确匹配，新增状态／时间／字面关键词组合筛选，本页及 total 同一只读快照。注册申请只发码，不保存用户或密码；确认提交邮箱、OTP 和暂存密码，全部事务提交后直接登录。存量未验证普通账号保留内部 ID，清除旧不可信凭据和会话；已验证账号不能借注册改密码。

已登录改密码、停用／恢复、详情／更多筛选、本人及后台会话列表／主动撤销四类 API 已全部完成。找回确认现已补齐，当步 1091 项回归通过：有效 OTP 后重置密码、全部旧会话撤销及审计同事务，不自动登录，五次错误耗尽，新旧密码不能等效；见[确认说明](api-password-reset-confirm.md)。已登录改密码仍保留原 Bearer；停用只手动恢复且不复活旧会话；本人会话有效即可，不要求近期登录，列表不返回 token。更换邮箱仍申请／确认两步、只保留当前会话，内部 ID／角色／密码不变。注册和更换邮箱不使用申请 ID 或终态状态机。首个超管使用 `bun run admin:init`。本轮未修改客户端；手机号／微信和真实上线验收仍有余项，内容模块不实施，见[模块进度](remaining-work.md#当前大模块账号与用户管理)。

邮箱注册的实现与数据库迁移基线见 [Better Auth 数据库会话基础](api-auth-foundation.md)。配置写入、管理员任免和更换邮箱申请／确认依赖已有 `0003`／`0004`；若尚未应用，需[显式执行迁移](api-registration-domains.md#本步代码运行与验证)，无需再次清库。这些后续接口复用已有迁移，只使用独立库验证，不连接业务库代为迁移。用户已确认改为全新 SQLite；随后已获整体验证授权并完成全部 API 的 SQLite 接入；正式入口统一使用 SQLite。

会员／兑换码本轮七项核心 API 已完成，76 项本步隔离库及当步 1241 项完整回归通过：本人查询／核销，后台会员只读，以及仅超管的生成／列表／详情／停用。Pro／Max 各自固定天数叠加，Lifetime 永久且可共存，首次一次赠点不过期；全局单次码、本人幂等和事务审计已验证。新增 `0005`／`0006` 的会员、兑换码、赠点表及客户端权限迁移，仅显式应用到隔离库；业务库需开发者自行迁移，不清理已有数据。设备规则由后续步骤独立实现，其他实际权益、同步、AI 消费和支付仍未实现。 [本轮契约、流程与验证](api-memberships.md)

设备模块已分步完成登录绑定／限额和本人列表／按设备退出：免费 1 台、有效 Pro／Lifetime 不限，Max 暂不授予设备权益且保留原数据。超限不自动踢旧设备，同设备重登只保留新会话；Pro 到期后缩减，旧未绑定会话需重登。本人列表按有效安装去重，按 UUID 完整退出并保留登记，支持当前设备，不扩张后台权限。最新 735 项常规＋654 项十四组隔离库共 1389 项通过（含本人设备 21 项契约／54 项真实库），测试环境已清理并停止。本步没有新迁移，既有 `0007`／`0008` 的业务库应用、客户端设备头／管理接入和真实验收仍待安排，不声称硬件认证。 [登录绑定流程](api-device-management.md) · [本人设备流程与验证](api-device-sessions.md)

通知与内容同步共用账号版本。内容写入在同一事务记录变更，提交后通过 SSE 唤醒客户端。客户端从内容库拉取详情并持久化已应用位置。 [内容同步契约](api-library.md) · [持久版本](api-sync-notifications.md) · [SSE 事件](api-sync-notification-stream.md)

超管审计只读查询已完成：按操作类型、操作者和时间范围筛选，使用保留微秒的游标分页，固定返回六字段，默认 20／上限 100。82 项新增测试及 1752 项完整回归通过；业务库须显式应用 `0011` 查询索引，管理界面和归档仍待安排。 [本步接口与验证](api-audit-events.md)

旧 Express 选型、注册安全规则、库的实测缺口和部署说明归档在 [`legacy/`](legacy/README.md)，只供参考，不是当前启动／迁移指引。
