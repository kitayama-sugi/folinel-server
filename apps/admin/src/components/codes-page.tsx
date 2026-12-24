import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useState, type FormEvent } from "react"
import { Copy, Plus, Ticket } from "lucide-react"
import { api, dateTime, formFilters, queryString } from "@/lib/api"
import {
  planNames,
  codeStatusNames,
  type Code,
  type CodePage,
  type CreatedCodes,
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

export function CodesPage() {
  const client = useQueryClient()
  const [filters, setFilters] = useState<Record<string, string>>({})
  const [offset, setOffset] = useState(0)
  const [creating, setCreating] = useState(false)
  const [selected, setSelected] = useState<Code | null>(null)
  const codes = useQuery({
    queryKey: ["codes", filters, offset],
    queryFn: ({ signal }) =>
      api<CodePage>(
        `/redemption-codes${queryString({ ...filters, offset, limit: 20 })}`,
        { signal }
      ),
  })
  return (
    <>
      <PageHeading
        title="兑换码"
        description="生成 Pro／Pro+ 兑换码，查看兑换状态与使用记录。"
        action={
          <Button onClick={() => setCreating(true)}>
            <Plus size={16} />
            生成兑换码
          </Button>
        }
      />
      <section className="data-panel">
        <div className="panel-heading">
          <div>
            <Ticket size={18} />
            <h2>兑换码记录</h2>
            {codes.data && !codes.error && <Badge>{codes.data.total}</Badge>}
          </div>
          <span>超级管理员</span>
        </div>
        <form
          className="filter-form filter-row"
          onSubmit={(event) => {
            event.preventDefault()
            setFilters(formFilters(event.currentTarget))
            setOffset(0)
          }}
        >
          <Field label="会员方案">
            <select name="plan">
              <option value="">全部方案</option>
              <option value="pro">Pro</option>
              <option value="pro_plus">Pro+</option>
            </select>
          </Field>
          <Field label="兑换状态">
            <select name="status">
              <option value="">全部状态</option>
              {Object.entries(codeStatusNames).map(([value, name]) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="批次 ID" className="field-wide">
            <input
              name="batchId"
              placeholder="输入完整批次 ID"
              pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
            />
          </Field>
          <Button type="submit">查询</Button>
        </form>
        <QueryState
          pending={codes.isPending}
          error={codes.error}
          retry={codes.refetch}
          empty={codes.data?.codes.length === 0}
        />
        {codes.data && !codes.error && codes.data.codes.length > 0 && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>兑换码尾号</th>
                  <th>会员方案</th>
                  <th>权益</th>
                  <th>状态</th>
                  <th>有效期至</th>
                  <th className="col-actions">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {codes.data.codes.map((code) => (
                  <tr key={code.id}>
                    <td className="mono">•••• {code.codeSuffix}</td>
                    <td>
                      <Badge tone="accent">{planNames[code.plan]}</Badge>
                    </td>
                    <td className="tabular-nums">{code.durationDays} 天</td>
                    <td>
                      <Badge
                        tone={
                          code.status === "available"
                            ? "positive"
                            : code.status === "disabled"
                              ? "danger"
                              : "neutral"
                        }
                      >
                        {codeStatusNames[code.status]}
                      </Badge>
                    </td>
                    <td className="tabular-nums">
                      {code.expiresAt ? dateTime(code.expiresAt) : "不限"}
                    </td>
                    <td className="col-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`查看尾号 ${code.codeSuffix}`}
                        onClick={() => setSelected(code)}
                      >
                        详情
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {codes.data && !codes.error && (
          <Pagination
            total={codes.data.total}
            offset={offset}
            onChange={setOffset}
            busy={codes.isFetching}
          />
        )}
      </section>
      <p className="page-note">
        兑换码原文仅在生成成功时显示一次。列表仅保留尾号与使用记录。
      </p>
      {creating && (
        <CreateCodes
          onClose={() => setCreating(false)}
          onCreated={() => {
            void client.invalidateQueries({ queryKey: ["codes"] })
          }}
        />
      )}
      {selected && (
        <CodeDetails code={selected} onClose={() => setSelected(null)} />
      )}
    </>
  )
}
function CreateCodes({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [created, setCreated] = useState<CreatedCodes | null>(null)
  const [copied, setCopied] = useState(false)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const fields = new FormData(event.currentTarget)
    const expiry = String(fields.get("expiresAt") ?? "")
    if (expiry && new Date(expiry).getTime() <= Date.now()) {
      setError("失效时间必须晚于当前时间。")
      return
    }
    setBusy(true)
    setError("")
    try {
      const result = await api<CreatedCodes>("/redemption-codes", {
        method: "POST",
        body: {
          plan: String(fields.get("plan")),
          count: Number(fields.get("count")),
          durationDays: Number(fields.get("durationDays")),
          ...(expiry ? { expiresAt: new Date(expiry).toISOString() } : {}),
        },
      })
      setCreated(result)
      onCreated()
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "生成失败，请先核对列表再重试。"
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={created ? "兑换码已生成" : "生成兑换码"}
      description={
        created
          ? "原文仅此一次展示，请保存后再关闭此窗口。"
          : "Pro／Pro+ 按固定 24 小时天数续期。Pro+ 按开通日刷新月度 AI 点数，提前续费不额外发点。"
      }
      onClose={onClose}
      busy={busy || !!created}
    >
      {created ? (
        <>
          <div className="notice">
            离开页面或刷新后将无法再次查看原文。请妥善保存。
          </div>
          <div className="generated-codes" aria-label="生成的兑换码">
            {created.codes.map((item) => (
              <code key={item.id}>{item.code}</code>
            ))}
          </div>
          <p className="muted wrap-anywhere">批次：{created.batchId}</p>
          {error && (
            <p role="alert" className="error-message">
              {error}
            </p>
          )}
          <div className="modal-footer">
            <Button
              variant="outline"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(
                    created.codes.map((item) => item.code).join("\n")
                  )
                  setCopied(true)
                  setError("")
                } catch {
                  setError("无法写入剪贴板，请手动选择并复制兑换码。")
                }
              }}
            >
              <Copy size={16} />
              {copied ? "已复制" : "复制全部"}
            </Button>
            <Button onClick={onClose}>已保存，关闭</Button>
          </div>
        </>
      ) : (
        <form onSubmit={submit}>
          <fieldset disabled={busy}>
            <div className="form-grid">
              <Field label="会员方案">
                <select name="plan" defaultValue="pro">
                  <option value="pro">Pro</option>
                  <option value="pro_plus">Pro+</option>
                </select>
              </Field>
              <Field label="数量">
                <input
                  name="count"
                  type="number"
                  min={1}
                  max={100}
                  required
                  defaultValue={1}
                />
              </Field>
              <Field label="会员天数">
                <input
                  name="durationDays"
                  type="number"
                  min={1}
                  max={3650}
                  required
                  defaultValue={30}
                />
              </Field>
              <Field label="兑换码失效时间（可选）">
                <input name="expiresAt" type="datetime-local" />
              </Field>
            </div>
            {error && (
              <p role="alert" className="error-message">
                {error}
              </p>
            )}
            <div className="modal-footer">
              <Button type="button" variant="outline" onClick={onClose}>
                取消
              </Button>
              <Button type="submit">{busy ? "正在生成…" : "确认生成"}</Button>
            </div>
          </fieldset>
        </form>
      )}
    </Modal>
  )
}
function CodeDetails({ code, onClose }: { code: Code; onClose: () => void }) {
  const client = useQueryClient()
  const [action, setAction] = useState<Action | null>(null)
  const details = useQuery({
    queryKey: ["code", code.id],
    queryFn: ({ signal }) =>
      api<Code>(`/redemption-codes/${code.id}`, { signal }),
  })
  const item = details.data
  return (
    <Modal
      title={`兑换码 · ${code.codeSuffix}`}
      description="查看此兑换码的权益与操作记录。"
      onClose={onClose}
    >
      <QueryState
        pending={details.isPending}
        error={details.error}
        retry={details.refetch}
      />
      {item && !details.error && (
        <>
          <dl className="detail-grid">
            <div>
              <dt>会员方案</dt>
              <dd>{planNames[item.plan]}</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>{codeStatusNames[item.status]}</dd>
            </div>
            <div>
              <dt>权益</dt>
              <dd>{item.durationDays} 天</dd>
            </div>
            <div>
              <dt>有效期至</dt>
              <dd>{item.expiresAt ? dateTime(item.expiresAt) : "不限"}</dd>
            </div>
            <div>
              <dt>创建时间</dt>
              <dd>{dateTime(item.createdAt)}</dd>
            </div>
            <div>
              <dt>兑换时间</dt>
              <dd>{dateTime(item.redeemedAt)}</dd>
            </div>
            <div className="full-width">
              <dt>批次 ID</dt>
              <dd className="mono">{item.batchId}</dd>
            </div>
            <div className="full-width">
              <dt>兑换用户</dt>
              <dd>{item.redeemedByUserId || "—"}</dd>
            </div>
            {item.disableReason && (
              <div className="full-width">
                <dt>停用原因</dt>
                <dd>{item.disableReason}</dd>
              </div>
            )}
          </dl>
          {item.status === "available" && (
            <div className="modal-footer">
              <Button
                variant="destructive"
                onClick={() =>
                  setAction({
                    title: "停用兑换码",
                    description: `停用尾号 ${item.codeSuffix} 的兑换码，停用后不能恢复。`,
                    label: "确认停用",
                    reason: true,
                    danger: true,
                    run: (reason) =>
                      api(`/redemption-codes/${item.id}/status`, {
                        method: "PATCH",
                        body: { disabled: true, reason },
                      }),
                  })
                }
              >
                停用兑换码
              </Button>
            </div>
          )}
        </>
      )}
      {action && (
        <ConfirmAction
          action={action}
          onClose={() => setAction(null)}
          onSuccess={() => {
            void client.invalidateQueries()
          }}
        />
      )}
    </Modal>
  )
}
