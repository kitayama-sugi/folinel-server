import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { Search, RefreshCw, ArrowUpRight, Users } from "lucide-react"
import { api, dateTime, formFilters, queryString } from "@/lib/api"
import type { AdminProfile } from "@/lib/admin-profile"
import {
  roleNames,
  planNames,
  type User,
  type UserDetail,
  type UserPage,
  type Memberships,
  type Session,
} from "@/lib/models"
import { Button } from "./ui/button"
import {
  Badge,
  ConfirmAction,
  Field,
  Modal,
  PageHeading,
  Pagination,
  QueryState,
  type Action,
} from "./admin-ui"

export function UsersPage({ profile }: { profile: AdminProfile }) {
  const [filters, setFilters] = useState<Record<string, string>>({})
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState<User | null>(null)
  const users = useQuery({
    queryKey: ["users", filters, offset],
    queryFn: ({ signal }) =>
      api<UserPage>(`/users${queryString({ ...filters, offset, limit: 20 })}`, {
        signal,
      }),
  })
  return (
    <>
      <PageHeading
        title="用户管理"
        description="查看账号状态，管理访问权限与登录会话。"
        action={
          <Button
            variant="outline"
            disabled={users.isFetching}
            onClick={() => void users.refetch()}
          >
            <RefreshCw size={16} />
            刷新列表
          </Button>
        }
      />
      <section className="data-panel">
        <div className="panel-heading">
          <div>
            <Users size={18} />
            <h2>账号目录</h2>
            {users.data && !users.error && <Badge>{users.data.total}</Badge>}
          </div>
          <span>
            {profile.role === "super_admin" ? "全部角色" : "普通用户"}
          </span>
        </div>
        <form
          className="filter-form"
          onSubmit={(event) => {
            event.preventDefault()
            setFilters(formFilters(event.currentTarget))
            setOffset(0)
          }}
        >
          <div className="filter-row">
            <Field label="搜索用户">
              <div className="search-field">
                <Search size={16} />
                <input
                  name="keyword"
                  maxLength={100}
                  placeholder="搜索名称或邮箱"
                />
              </div>
            </Field>
            <Field label="账号状态">
              <select name="banned">
                <option value="">全部状态</option>
                <option value="false">正常</option>
                <option value="true">已停用</option>
              </select>
            </Field>
            {profile.role === "super_admin" && (
              <Field label="账号角色">
                <select name="role">
                  <option value="">全部角色</option>
                  {Object.entries(roleNames).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Button type="submit">查询</Button>
          </div>
          <details className="advanced-filters">
            <summary>更多筛选</summary>
            <div className="filter-row">
              <Field label="精确邮箱">
                <input
                  name="email"
                  type="email"
                  maxLength={254}
                  placeholder="完整邮箱地址"
                />
              </Field>
              <Field label="邮箱验证">
                <select name="emailVerified">
                  <option value="">全部</option>
                  <option value="true">已验证</option>
                  <option value="false">未验证</option>
                </select>
              </Field>
              <Field label="注册时间起">
                <input name="createdFrom" type="datetime-local" />
              </Field>
              <Field label="注册时间止">
                <input name="createdTo" type="datetime-local" />
              </Field>
            </div>
          </details>
        </form>
        <QueryState
          pending={users.isPending}
          error={users.error}
          retry={users.refetch}
          empty={users.data?.users.length === 0}
        />
        {users.data && !users.error && users.data.users.length > 0 && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>用户</th>
                  <th>角色</th>
                  <th>账号状态</th>
                  <th>邮箱验证</th>
                  <th>
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {users.data.users.map((user) => (
                  <tr key={user.id}>
                    <td>
                      <div className="user-cell">
                        <span className="avatar">
                          {user.email[0].toUpperCase()}
                        </span>
                        <div>
                          <strong>{user.email}</strong>
                          <span title={user.id}>{user.id}</span>
                        </div>
                      </div>
                    </td>
                    <td>{roleNames[user.role]}</td>
                    <td>
                      <Badge tone={user.banned ? "danger" : "positive"}>
                        {user.banned ? "已停用" : "正常"}
                      </Badge>
                    </td>
                    <td>
                      <span
                        className={
                          user.emailVerified ? "muted" : "warning-text"
                        }
                      >
                        {user.emailVerified ? "已验证" : "未验证"}
                      </span>
                    </td>
                    <td>
                      <Button
                        variant="ghost"
                        onClick={() => setSelected(user)}
                        aria-label={`查看 ${user.email}`}
                      >
                        查看
                        <ArrowUpRight size={15} />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {users.data && !users.error && (
          <Pagination
            total={users.data.total}
            offset={offset}
            onChange={setOffset}
            busy={users.isFetching}
          />
        )}
      </section>
      <p className="page-note">
        停用账号会撤销其登录会话；恢复后需要重新登录。
      </p>
      {selected && (
        <UserDialog
          user={selected}
          profile={profile}
          onClose={() => setSelected(null)}
        />
      )}
    </>
  )
}
function UserDialog({
  user,
  profile,
  onClose,
}: {
  user: User
  profile: AdminProfile
  onClose: () => void
}) {
  const client = useQueryClient()
  const base = `/users/${encodeURIComponent(user.id)}`
  const [action, setAction] = useState<Action | null>(null)
  const detail = useQuery({
    queryKey: ["user", user.id],
    queryFn: ({ signal }) => api<UserDetail>(base, { signal }),
  })
  const membership = useQuery({
    queryKey: ["membership", user.id],
    queryFn: ({ signal }) =>
      api<Memberships>(`${base}/memberships`, { signal }),
  })
  const effectivePlan = membership.data?.memberships.some(
    (item) => item.plan === "pro_plus" && item.active
  )
    ? "Pro+"
    : membership.data?.memberships.some(
          (item) => item.plan === "pro" && item.active
        )
      ? "Pro"
      : "Free"
  const target = detail.data ?? user
  const canManage =
    target.id !== profile.id &&
    target.role !== "super_admin" &&
    (profile.role === "super_admin" || target.role === "user")
  const sessions = useQuery({
    queryKey: ["sessions", user.id],
    queryFn: ({ signal }) =>
      api<{ sessions: Session[] }>(`${base}/sessions`, { signal }),
    enabled: canManage,
  })
  function refresh() {
    void client.invalidateQueries()
  }
  return (
    <Modal wide title="用户详情" description={user.email} onClose={onClose}>
      <QueryState
        pending={detail.isPending}
        error={detail.error}
        retry={detail.refetch}
      />
      {detail.data && !detail.error && (
        <>
          <dl className="detail-grid">
            <div>
              <dt>名称</dt>
              <dd>{detail.data.name || "—"}</dd>
            </div>
            <div>
              <dt>角色</dt>
              <dd>{roleNames[detail.data.role]}</dd>
            </div>
            <div>
              <dt>注册时间</dt>
              <dd>{dateTime(detail.data.createdAt)}</dd>
            </div>
            <div>
              <dt>最近更新</dt>
              <dd>{dateTime(detail.data.updatedAt)}</dd>
            </div>
            <div>
              <dt>邮箱验证</dt>
              <dd>{detail.data.emailVerified ? "已验证" : "未验证"}</dd>
            </div>
            <div>
              <dt>账号状态</dt>
              <dd>
                <Badge tone={detail.data.banned ? "danger" : "positive"}>
                  {detail.data.banned ? "已停用" : "正常"}
                </Badge>
              </dd>
            </div>
            <div className="full-width">
              <dt>用户 ID</dt>
              <dd className="mono">{detail.data.id}</dd>
            </div>
            {detail.data.banReason && (
              <div className="full-width">
                <dt>停用原因</dt>
                <dd>{detail.data.banReason}</dd>
              </div>
            )}
          </dl>
          <section className="detail-section">
            <h3>
              会员权益 <span>只读</span>
            </h3>
            <QueryState
              pending={membership.isPending}
              error={membership.error}
              retry={membership.refetch}
            />
            {membership.data && !membership.error && (
              <>
                <p className="membership-current">
                  当前方案：{effectivePlan} ·{" "}
                  {effectivePlan === "Free" ? "最多两台设备" : "设备不限"}
                </p>
                <div className="membership-grid">
                  {membership.data.memberships.map((item) => (
                    <div key={item.plan}>
                      <strong>{planNames[item.plan]}</strong>
                      <Badge tone={item.active ? "positive" : "neutral"}>
                        {item.active ? "有效 · 设备不限" : "未生效"}
                      </Badge>
                      <span>
                        {item.expiresAt
                          ? `${planNames[item.plan]} ${item.active ? "到期时间" : "已到期"}：${dateTime(item.expiresAt)}`
                          : `尚未开通 ${planNames[item.plan]}`}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>
          {canManage && (
            <>
              <section className="detail-section">
                <div className="section-heading">
                  <h3>登录会话</h3>
                  {!!sessions.data?.sessions.length && (
                    <Button
                      variant="outline"
                      onClick={() =>
                        setAction({
                          title: "退出全部会话",
                          description: `将撤销 ${user.email} 的全部登录会话。用户可以重新登录。`,
                          label: "确认退出全部",
                          danger: true,
                          run: () =>
                            api(`${base}/sessions`, { method: "DELETE" }),
                        })
                      }
                    >
                      全部退出
                    </Button>
                  )}
                </div>
                <QueryState
                  pending={sessions.isPending}
                  error={sessions.error}
                  retry={sessions.refetch}
                  empty={sessions.data?.sessions.length === 0}
                />
                {sessions.data &&
                  !sessions.error &&
                  sessions.data.sessions.map((session) => (
                    <div className="session-row" key={session.id}>
                      <div>
                        <strong>
                          {session.userAgent || "未提供客户端信息"}
                        </strong>
                        <span>
                          {session.ipAddress || "IP 未提供"} ·{" "}
                          {dateTime(session.createdAt)} 登录
                        </span>
                        <span>到期：{dateTime(session.expiresAt)}</span>
                      </div>
                      <Button
                        variant="outline"
                        onClick={() =>
                          setAction({
                            title: "撤销登录会话",
                            description: `使 ${user.email} 的此条会话立即失效。`,
                            label: "确认撤销",
                            danger: true,
                            run: () =>
                              api(
                                `${base}/sessions/${encodeURIComponent(session.id)}`,
                                { method: "DELETE" }
                              ),
                          })
                        }
                      >
                        撤销
                      </Button>
                    </div>
                  ))}
                <p className="page-note">
                  客户端信息仅为登录线索，会话数不代表设备数或当前在线数。
                </p>
              </section>
              <div className="detail-actions">
                {profile.role === "super_admin" && (
                  <Button
                    variant="outline"
                    onClick={() =>
                      setAction({
                        title:
                          target.role === "admin" ? "撤销管理员" : "设为管理员",
                        description: `调整 ${user.email} 的管理权限，后续请求按新角色校验。`,
                        label: "确认调整",
                        run: () =>
                          api(`${base}/role`, {
                            method: "PATCH",
                            body: {
                              role: target.role === "admin" ? "user" : "admin",
                            },
                          }),
                      })
                    }
                  >
                    {target.role === "admin" ? "撤销管理员" : "设为管理员"}
                  </Button>
                )}
                <Button
                  variant={target.banned ? "default" : "destructive"}
                  onClick={() =>
                    setAction({
                      title: target.banned ? "恢复账号" : "停用账号",
                      description: target.banned
                        ? `恢复 ${user.email} 的登录资格。旧会话不会恢复。`
                        : `停用 ${user.email} 并退出其全部会话，请填写原因。`,
                      label: target.banned ? "确认恢复" : "确认停用",
                      reason: !target.banned,
                      danger: !target.banned,
                      run: (reason) =>
                        api(`${base}/status`, {
                          method: "PATCH",
                          body: target.banned
                            ? { banned: false }
                            : { banned: true, reason },
                        }),
                    })
                  }
                >
                  {target.banned ? "恢复账号" : "停用账号"}
                </Button>
              </div>
            </>
          )}
        </>
      )}
      {action && (
        <ConfirmAction
          action={action}
          onClose={() => setAction(null)}
          onSuccess={refresh}
        />
      )}
    </Modal>
  )
}
