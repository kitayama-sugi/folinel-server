import { useQuery } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { useState, type FormEvent } from "react"
import type { UsageReport } from "../../../api/src/routes/ai-providers/model"
import type { VectorUsageReport } from "../../../api/src/routes/vectors/model"
import { ApiError, api } from "@/lib/api"
import { Badge, Field, Modal, PageHeading, QueryState } from "./admin-ui"
import { Button } from "./ui/button"

type BillTarget = {
  endpoint: "/ai-usage/cost" | "/vector-usage/cost"
  row: {
    month: string
    providerId: string
    revision: number
    name: string
    costFen: number | null
  }
}
type WalletUsage = {
  month: string
  unitScale: 500
  categories: {
    category: string
    requests: number
    settled: number
    released: number
    reserved: number
    chargedUnits: number
  }[]
}
const categories: Record<string, string> = {
  generation: "官方生成",
  embedding_index: "向量索引",
  embedding_query: "向量检索",
}
const number = (value: number) =>
  value.toLocaleString("zh-CN", { maximumFractionDigits: 3 })
const money = (fen: number) => `¥${(fen / 100).toFixed(2)}`
const average = (ms: number, count: number) =>
  count ? `${number(Math.round(ms / count))} ms` : "—"

function Bill({
  target,
  close,
  reload,
}: {
  target: BillTarget
  close: () => void
  reload: () => Promise<unknown>
}) {
  const { endpoint, row } = target
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [mustReload, setMustReload] = useState(false)
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || mustReload) return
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
      await api(endpoint, {
        method: "PUT",
        body: {
          month,
          providerId,
          revision,
          costFen: value ? Math.round(Number(value) * 100) : null,
        },
      })
      await reload()
      close()
    } catch (e) {
      setBusy(false)
      if (
        e instanceof ApiError &&
        (e.status === 409 || e.status === 0 || e.status >= 500)
      ) {
        setMustReload(true)
        reload()
        setError(
          e.status === 409
            ? "账单已被更新，请关闭后核对最新金额，再重新编辑。"
            : "保存结果尚未确认，请关闭后核对最新账单，再决定是否重试。"
        )
      } else {
        setError(e instanceof Error ? e.message : "保存失败，请刷新后重试。")
      }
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
              disabled={mustReload}
            />
          </Field>
          {error && (
            <p role="alert" className="error-message">
              {error}
            </p>
          )}
          <div className="modal-footer">
            <Button type="button" variant="outline" onClick={close}>
              {mustReload ? "关闭" : "取消"}
            </Button>
            <Button type="submit" disabled={mustReload}>
              保存账单
            </Button>
          </div>
        </fieldset>
      </form>
    </Modal>
  )
}

function Summary({
  report,
  vectorReport,
  wallet,
}: {
  report: UsageReport
  vectorReport?: VectorUsageReport
  wallet?: WalletUsage
}) {
  const { providers } = report
  const points =
    wallet &&
    (wallet.categories.find((row) => row.category === "generation")
      ?.chargedUnits ?? 0) / wallet.unitScale
  const cost = providers.reduce((sum, row) => sum + (row.costFen ?? 0), 0)
  const missing = providers.filter((row) => row.costFen === null).length
  const verified = providers.length > 0 && !missing

  const vectorProviders = vectorReport?.providers ?? []
  const vectorPoints =
    wallet &&
    wallet.categories
      .filter(
        (row) =>
          row.category === "embedding_index" ||
          row.category === "embedding_query"
      )
      .reduce((sum, row) => sum + row.chargedUnits, 0) / wallet.unitScale
  const vectorCost = vectorProviders.reduce(
    (sum, row) => sum + (row.costFen ?? 0),
    0
  )
  const vectorMissing = vectorProviders.filter(
    (row) => row.costFen === null
  ).length
  const vectorVerified = vectorProviders.length > 0 && !vectorMissing

  const items = [
    [
      "AI 已录入成本",
      providers.length === missing ? "—" : money(cost),
      `共 ${providers.length} 个站点 · ${missing} 个待核账`,
    ],
    [
      "AI 每千点成本",
      verified && points ? money((cost * 1000) / points) : "—",
      missing ? "全部核账后计算" : "按实际扣点折算，含测试费用",
    ],
    [
      "向量已录入成本",
      vectorProviders.length === vectorMissing ? "—" : money(vectorCost),
      `共 ${vectorProviders.length} 个站点 · ${vectorMissing} 个待核账`,
    ],
    [
      "向量每千点成本",
      vectorVerified && vectorPoints
        ? money((vectorCost * 1000) / vectorPoints)
        : "—",
      vectorMissing ? "全部核账后计算" : "按索引与检索实际扣点折算",
    ],
  ]
  return (
    <dl className="mb-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {items.map(([title, value, note]) => (
        <div className="data-panel p-4 sm:p-5" key={title}>
          <dt className="text-xs font-medium text-muted-foreground">{title}</dt>
          <dd className="my-2 text-2xl font-semibold tracking-tight break-all tabular-nums">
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
  const [editing, setEditing] = useState<BillTarget>()
  const valid = /^20\d\d-(0[1-9]|1[0-2])$/.test(month)
  const query = useQuery({
    queryKey: ["ai-usage", month],
    enabled: valid,
    queryFn: ({ signal }) =>
      api<UsageReport>(`/ai-usage?month=${month}`, { signal }),
  })
  const vectorQuery = useQuery({
    queryKey: ["vector-usage", month],
    enabled: valid,
    queryFn: ({ signal }) =>
      api<VectorUsageReport>(`/vector-usage?month=${month}`, { signal }),
  })
  const wallet = useQuery({
    queryKey: ["ai-wallet-usage", month],
    enabled: valid,
    queryFn: ({ signal }) =>
      api<WalletUsage>(`/ai-wallet-usage?month=${month}`, { signal }),
  })
  const data = valid && !query.error ? query.data : undefined
  const vectorData = valid && !vectorQuery.error ? vectorQuery.data : undefined
  const walletData = valid && !wallet.error ? wallet.data : undefined
  return (
    <>
      <PageHeading
        title="AI 用量与成本"
        description="按上海自然月统计。钱包按请求预留时间归属；生成与向量站点按各次尝试开始时间归属。"
        action={
          <Button
            variant="outline"
            disabled={
              !valid ||
              query.isFetching ||
              vectorQuery.isFetching ||
              wallet.isFetching
            }
            onClick={() => {
              void query.refetch()
              void vectorQuery.refetch()
              void wallet.refetch()
            }}
          >
            <RefreshCw size={16} />
            刷新
          </Button>
        }
      />
      <div className="mb-5 w-full sm:w-56">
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
          <Summary report={data} vectorReport={vectorData} wallet={walletData} />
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
                      ].map((text, index, list) => (
                        <th
                          key={text}
                          className={
                            index === list.length - 1 ? "col-num" : undefined
                          }
                        >
                          {text}
                        </th>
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
                        <td className="tabular-nums">
                          {row.costFen === null ? (
                            <Badge tone="warning">待核账</Badge>
                          ) : (
                            money(row.costFen)
                          )}
                        </td>
                        <td>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={query.isFetching}
                            onClick={() =>
                              setEditing({ endpoint: "/ai-usage/cost", row })
                            }
                          >
                            {row.costFen === null ? "录入账单" : "修改账单"}
                          </Button>
                        </td>
                        <td className="tabular-nums">
                          {number(row.calls)} / {number(row.tests)}
                        </td>
                        <td className="tabular-nums">
                          {number(row.failed)} / {number(row.cancelled)}
                        </td>
                        <td className="tabular-nums">
                          {number(row.inputCharacters)} /{" "}
                          {number(row.outputCharacters)}
                        </td>
                        <td className="tabular-nums">
                          {average(row.firstTextMs, row.firstTextCount)} /{" "}
                          {average(row.latencyMs, row.calls)}
                        </td>
                        <td className="col-num tabular-nums">
                          {row.costFen === null || row.calls === 0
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
        </>
      )}
      {valid && (
        <section className="data-panel mb-5">
          <div className="panel-heading flex-wrap">
            <h2>向量站点核账</h2>
            <span>调用包含重试与测试，按输入非空白字符统计</span>
          </div>
          <QueryState
            pending={vectorQuery.isPending}
            error={vectorQuery.error}
            retry={vectorQuery.refetch}
          />
          {vectorData &&
            (vectorData.providers.length ? (
              <div className="table-scroll">
                <table aria-label="向量站点核账">
                  <thead>
                    <tr>
                      {[
                        "站点",
                        "月账单",
                        "核账",
                        "调用 / 测试",
                        "失败 / 取消",
                        "输入字数",
                        "平均总耗时",
                        "每次调用成本",
                      ].map((text, index, list) => (
                        <th
                          key={text}
                          className={
                            index === list.length - 1 ? "col-num" : undefined
                          }
                        >
                          {text}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {vectorData.providers.map((row) => (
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
                        <td className="tabular-nums">
                          {row.costFen === null ? (
                            <Badge tone="warning">待核账</Badge>
                          ) : (
                            money(row.costFen)
                          )}
                        </td>
                        <td>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={vectorQuery.isFetching}
                            onClick={() =>
                              setEditing({
                                endpoint: "/vector-usage/cost",
                                row,
                              })
                            }
                          >
                            {row.costFen === null ? "录入账单" : "修改账单"}
                          </Button>
                        </td>
                        <td className="tabular-nums">
                          {number(row.calls)} / {number(row.tests)}
                        </td>
                        <td className="tabular-nums">
                          {number(row.failed)} / {number(row.cancelled)}
                        </td>
                        <td className="tabular-nums">
                          {number(row.inputCharacters)}
                        </td>
                        <td className="tabular-nums">
                          {average(row.latencyMs, row.calls)}
                        </td>
                        <td className="col-num tabular-nums">
                          {row.costFen === null || row.calls === 0
                            ? "—"
                            : `¥${number(row.costFen / 100 / row.calls)}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="p-6 text-sm text-muted-foreground">
                本月暂无向量站点调用
              </p>
            ))}
        </section>
      )}
      {valid && (
        <section className="data-panel">
          <div className="panel-heading">
            <h2>钱包分类用量</h2>
          </div>
          <QueryState
            pending={wallet.isPending}
            error={wallet.error}
            retry={wallet.refetch}
          />
          {walletData &&
            (walletData.categories.length ? (
              <div className="table-scroll">
                <table aria-label="钱包分类用量">
                  <thead>
                    <tr>
                      <th>分类</th>
                      <th className="col-num">请求</th>
                      <th className="col-num">已结算</th>
                      <th className="col-num">已释放</th>
                      <th className="col-num">预留中</th>
                      <th className="col-num">实际扣点</th>
                    </tr>
                  </thead>
                  <tbody>
                    {walletData.categories.map((row) => (
                      <tr key={row.category}>
                        <td>{categories[row.category] ?? row.category}</td>
                        <td className="col-num tabular-nums">
                          {number(row.requests)}
                        </td>
                        <td className="col-num tabular-nums">
                          {number(row.settled)}
                        </td>
                        <td className="col-num tabular-nums">
                          {number(row.released)}
                        </td>
                        <td className="col-num tabular-nums">
                          {number(row.reserved)}
                        </td>
                        <td className="col-num tabular-nums">
                          {number(row.chargedUnits / walletData.unitScale)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="p-6 text-sm text-muted-foreground">
                本月暂无钱包用量
              </p>
            ))}
        </section>
      )}
      {data && (
        <p className="page-note">
          站点字数包含固定阅读指令，发生断流或截断时可能与会员计费字数不同。费用以人工核对的人民币账单为准。
        </p>
      )}
      {editing && (
        <Bill
          target={editing}
          close={() => setEditing(undefined)}
          reload={() =>
            editing.endpoint === "/ai-usage/cost"
              ? query.refetch()
              : vectorQuery.refetch()
          }
        />
      )}
    </>
  )
}
