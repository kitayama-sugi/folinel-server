import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useState, type FormEvent } from "react"
import { Globe2, Plus, Trash2 } from "lucide-react"
import { api } from "@/lib/api"
import { Button } from "./ui/button"
import {
  Badge,
  ConfirmAction,
  Field,
  Modal,
  PageHeading,
  QueryState,
  type Action,
} from "./admin-ui"
export function DomainsPage() {
  const client = useQueryClient()
  const [adding, setAdding] = useState(false)
  const [action, setAction] = useState<Action | null>(null)
  const domains = useQuery({
    queryKey: ["domains"],
    queryFn: ({ signal }) =>
      api<{ domain: string }[]>("/blocked-email-domains", { signal }),
  })
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["domains"] })
  }
  return (
    <>
      <PageHeading
        title="邮箱域名"
        description="管理新注册与更换邮箱时的域名限制。"
        action={
          <Button onClick={() => setAdding(true)}>
            <Plus size={16} />
            添加限制
          </Button>
        }
      />
      <div className="notice">
        规则同时适用于域名及其子域名。已有账号仍可登录和找回密码。
      </div>
      <section className="data-panel">
        <div className="panel-heading">
          <div>
            <Globe2 size={18} />
            <h2>受限域名</h2>
            {domains.data && !domains.error && (
              <Badge>{domains.data.length}</Badge>
            )}
          </div>
          <span>超级管理员</span>
        </div>
        <QueryState
          pending={domains.isPending}
          error={domains.error}
          retry={domains.refetch}
          empty={domains.data?.length === 0}
        />
        {domains.data && !domains.error && domains.data.length > 0 && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>域名</th>
                  <th>适用范围</th>
                  <th className="col-actions">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {domains.data.map(({ domain }) => (
                  <tr key={domain}>
                    <td>
                      <strong className="mono">{domain}</strong>
                    </td>
                    <td className="muted">新注册、更换邮箱</td>
                    <td className="col-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`移除 ${domain}`}
                        onClick={() =>
                          setAction({
                            title: "移除域名限制",
                            description: `移除 ${domain} 的规则。若仍有父域名规则，相关邮箱仍会受到限制。`,
                            label: "确认移除",
                            danger: true,
                            run: () =>
                              api(
                                `/blocked-email-domains/${encodeURIComponent(domain)}`,
                                { method: "DELETE" }
                              ),
                          })
                        }
                      >
                        <Trash2 size={15} aria-hidden="true" />
                        移除
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {adding && (
        <AddDomain onClose={() => setAdding(false)} onAdded={refresh} />
      )}
      {action && (
        <ConfirmAction
          action={action}
          onClose={() => setAction(null)}
          onSuccess={refresh}
        />
      )}
    </>
  )
}
function AddDomain({
  onClose,
  onAdded,
}: {
  onClose: () => void
  onAdded: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const domain = String(
      new FormData(event.currentTarget).get("domain")
    ).trim()
    setBusy(true)
    setError("")
    try {
      await api("/blocked-email-domains", { method: "POST", body: { domain } })
      onAdded()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加失败，请稍后重试。")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title="添加域名限制"
      description="只填写域名，例如 example.com；服务器会统一格式。"
      onClose={onClose}
      busy={busy}
    >
      <form onSubmit={submit}>
        <fieldset disabled={busy}>
          <Field label="邮箱域名">
            <input
              name="domain"
              autoComplete="off"
              required
              maxLength={1024}
              placeholder="example.com"
            />
          </Field>
          {error && (
            <p className="error-message" role="alert">
              {error}
            </p>
          )}
          <div className="modal-footer">
            <Button type="button" variant="outline" onClick={onClose}>
              取消
            </Button>
            <Button type="submit">{busy ? "正在添加…" : "确认添加"}</Button>
          </div>
        </fieldset>
      </form>
    </Modal>
  )
}
