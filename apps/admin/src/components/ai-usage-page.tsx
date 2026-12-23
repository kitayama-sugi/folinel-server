import { useQuery } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { useState, type FormEvent } from "react"
import type { UsageReport } from "../../../api/src/routes/ai-providers/model"
import { api } from "@/lib/api"
import { Badge, Field, Modal, PageHeading, QueryState } from "./admin-ui"
import { Button } from "./ui/button"

type Station = UsageReport["providers"][number]
const number = (value: number) =>
  value.toLocaleString("zh-CN", { maximumFractionDigits: 3 })
const money = (fen: number) => `¥${(fen / 100).toFixed(2)}`
const average = (ms: number, count: number) =>
  count ? `${number(Math.round(ms / count))} ms` : "—"

function Bill({
  row,
  close,
  reload,
}: {
  row: Station
  close: () => void
  reload: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const value = String(
      new FormData(event.currentTarget).get("amount") ?? ""
    ).trim()
    if (value && !/^\d{1,9}(\.\d{1,2})?$/.test(value)) {
      setError("请填写非负金额，整数最多九位，小数最多两位。")
      return
    }
    setBusy(true)
    const { month, providerId, revision } = row
    try {
      await api("/ai-usage/cost", {
        method: "PUT",
        body: {
          month,
          providerId,
          revision,
          costFen: value ? Math.round(Number(value) * 100) : null,
        },
      })
      close()
      reload()
    } catch (e) {
      setBusy(false)
      setError(e instanceof Error ? e.message : "保存失败，请刷新后重试。")
    }
  }
  return (
    <Modal
      title={`${row.name} · ${row.month}`}
      description="按供应商账单填写该月总费用，包含重试和测试。填 0 表示免费，留空恢复待核账。"
      onClose={close}
      busy={busy}
    >
      <form onSubmit={save}>
        <fieldset disabled={busy}>
          <Field label="账单金额（元）">
            <input
              name="amount"
              inputMode="decimal"
              autoComplete="off"
              defaultValue={
                row.costFen === null ? "" : (row.costFen / 100).toFixed(2)
              }
            />
          </Field>
          {error && (
            <p role="alert" className="error-message">
              {error}
            </p>
          )}
          <div className="modal-footer">
            <Button type="button" variant="outline" onClick={close}>
              取消
            </Button>
            <Button type="submit">保存账单</Button>
          </div>
        </fieldset>
      </form>
    </Modal>
  )
}

function Summary({ report }: { report: UsageReport }) {
  const { daily, providers, users } = report
  const total = (key: Exclude<keyof UsageReport["daily"][number], "day">) =>
    daily.reduce((sum, row) => sum + row[key], 0)
  const points = total("chargedUnits") / 1000
  const cost = providers.reduce((sum, row) => sum + (row.costFen ?? 0), 0)
  const missing = providers.filter((row) => row.costFen === null).length
  const verified = providers.length > 0 && !missing
  const items = [
    [
      "生成请求",
      number(total("requests")),
      `${number(users)} 个账号 · 完成 ${number(total("completed"))} 次`,
    ],
    [
      "实际扣点",
      number(points),
      `输入 ${number(total("inputCharacters"))} 字 · 输出 ${number(total("outputCharacters"))} 字`,
    ],
    [
      "已录入成本",
      providers.length === missing ? "—" : money(cost),
      `共 ${providers.length} 个站点 · ${missing} 个待核账`,
    ],
    [
      "每千点成本",
      verified && points ? money((cost * 1000) / points) : "—",
      missing ? "全部核账后计算" : "按实际扣点折算，含测试费用",
    ],
  ]
  return (
    <dl className="mb-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {items.map(([title, value, note]) => (
        <div className="data-panel p-5" key={title}>
          <dt className="text-xs text-muted-foreground">{title}</dt>
          <dd className="my-2 text-2xl font-semibold break-all tabular-nums">
            {value}
          </dd>
          <dd className="text-xs text-muted-foreground">{note}</dd>
        </div>
      ))}
    </dl>
  )
}

export function AiUsagePage() {
  const [month, setMonth] = useState(() =>
    new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7)
  )
  const [editing, setEditing] = useState<Station>()
  const valid = /^20\d\d-(0[1-9]|1[0-2])$/.test(month)
  const query = useQuery({
    queryKey: ["ai-usage", month],
    enabled: valid,
    queryFn: ({ signal }) =>
      api<UsageReport>(`/ai-usage?month=${month}`, { signal }),
  })
  const data = valid && !query.error ? query.data : undefined
  return (
    <>
      <PageHeading
        title="AI 用量与成本"
        description="按上海自然月统计官方生成服务。会员请求按预留时间归属，站点按每次尝试开始时间归属。"
        action={
          <Button
            variant="outline"
            disabled={!valid || query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw size={16} />
            刷新
          </Button>
        }
      />
      <div className="mb-5 w-48">
        <Field label="统计月份">
          <input
            type="month"
            min="2000-01"
            max="2099-12"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
          />
        </Field>
      </div>
      {!valid ? (
        <p role="alert">请选择有效月份。</p>
      ) : (
        <QueryState
          pending={query.isPending}
          error={query.error}
          retry={query.refetch}
        />
      )}
      {data && (
        <>
          <Summary report={data} />
          <section className="data-panel mb-5">
            <div className="panel-heading flex-wrap">
              <h2>中转站核账</h2>
              <span>调用包含重试与测试，首字耗时只统计有文字返回的调用</span>
            </div>
            {!data.providers.length ? (
              <p className="p-6 text-sm text-muted-foreground">
                本月暂无站点调用
              </p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      {[
                        "站点",
                        "月账单",
                        "核账",
                        "调用 / 测试",
                        "失败 / 取消",
                        "输入 / 输出字数",
                        "平均首字 / 总耗时",
                        "每次调用成本",
                      ].map((text) => (
                        <th key={text}>{text}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.providers.map((row) => (
                      <tr key={row.providerId}>
                        <td>
                          {row.name}
                          <div
                            className="text-xs text-muted-foreground"
                            title={row.providerId}
                          >
                            {row.providerId.slice(0, 8)}
                          </div>
                        </td>
                        <td>
                          {row.costFen === null ? (
                            <Badge>待核账</Badge>
                          ) : (
                            money(row.costFen)
                          )}
                        </td>
                        <td>
                          <Button
                            variant="outline"
                            onClick={() => setEditing(row)}
                          >
                            {row.costFen === null ? "录入账单" : "修改账单"}
                          </Button>
                        </td>
                        <td>
                          {number(row.calls)} / {number(row.tests)}
                        </td>
                        <td>
                          {number(row.failed)} / {number(row.cancelled)}
                        </td>
                        <td>
                          {number(row.inputCharacters)} /{" "}
                          {number(row.outputCharacters)}
                        </td>
                        <td>
                          {average(row.firstTextMs, row.firstTextCount)} /{" "}
                          {average(row.latencyMs, row.calls)}
                        </td>
                        <td>
                          {row.costFen === null
                            ? "—"
                            : `¥${number(row.costFen / 100 / row.calls)}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <section className="data-panel">
            <div className="panel-heading flex-wrap">
              <h2>每日生成请求</h2>
              <span>同一次生成切换站点只计一笔请求</span>
            </div>
            {!data.daily.length ? (
              <p className="p-6 text-sm text-muted-foreground">
                本月暂无生成请求
              </p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      {[
                        "日期",
                        "请求",
                        "完成",
                        "失败",
                        "取消",
                        "未结算",
                        "输入字数",
                        "输出字数",
                        "实际扣点",
                      ].map((text) => (
                        <th key={text}>{text}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.daily.map((day) => (
                      <tr key={day.day}>
                        <td>{day.day}</td>
                        {[
                          day.requests,
                          day.completed,
                          day.failed,
                          day.cancelled,
                          day.pending,
                          day.inputCharacters,
                          day.outputCharacters,
                          day.chargedUnits / 1000,
                        ].map((value, i) => (
                          <td key={i}>{number(value)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <p className="page-note">
            站点字数包含固定阅读指令，发生断流或截断时可能与会员计费字数不同。费用以人工核对的人民币账单为准，不包含向量服务。
          </p>
        </>
      )}
      {editing && (
        <Bill
          row={editing}
          close={() => setEditing(undefined)}
          reload={() => void query.refetch()}
        />
      )}
    </>
  )
}
