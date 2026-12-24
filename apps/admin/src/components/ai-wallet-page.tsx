import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useState, type FormEvent } from "react"
import { ApiError, api, dateTime } from "@/lib/api"
import {
  Badge,
  ConfirmAction,
  Field,
  Modal,
  PageHeading,
  QueryState,
  type Action,
} from "./admin-ui"
import { Button } from "./ui/button"

type WalletDetail = {
  wallet: {
    eligible: boolean
    unitScale: 500
    giftUnits: number
    purchasedUnits: number
    reservedGiftUnits: number
    reservedPurchasedUnits: number
    period: {
      startsAt: string
      endsAt: string
      grantedUnits: number
      remainingUnits: number
    } | null
  }
  ledger: {
    id: string
    entryType: string
    category: string
    giftDelta: number
    purchasedDelta: number
    createdAt: string
  }[]
}
type PurchaseCode = {
  id: string
  suffix: string
  units: number
  status: "active" | "expired" | "disabled" | "redeemed"
  createdAt: string
  expiresAt: string | null
}
const codeEndpoint = "/ai-purchase-codes"
const codeKey = ["ai-purchase-codes"]
const codeStatuses = {
  active: "可用",
  expired: "已过期",
  disabled: "已停用",
  redeemed: "已核销",
}
const formatPoints = (units: number, scale: number) =>
  (units / scale).toLocaleString("zh-CN", { maximumFractionDigits: 3 })
const pointAmount = (form: FormData) => Number(form.get("points"))
const validPoints = (points: number) =>
  Number.isInteger(points) && points >= 1 && points <= 1_000_000
const walletEndpoint = (userId: string) =>
  `/ai-wallets/${encodeURIComponent(userId)}`

function PointsField({ label = "购买点数" } = {}) {
  return (
    <Field label={label}>
      <input
        name="points"
        type="number"
        required
        min={1}
        max={1_000_000}
        step={1}
      />
    </Field>
  )
}

type Grant = { userId: string; points: number; requestId: string }
type Reversal = { userId: string; grantId: string; points: number }
const ledgerId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const isUnknown = (error: unknown) =>
  error instanceof ApiError && (error.status === 0 || error.status >= 500)

function AccountWallet() {
  const client = useQueryClient()
  const [userId, setUserId] = useState("")
  const [grant, setGrant] = useState<Grant>()
  const [pendingGrant, setPendingGrant] = useState<Grant>()
  const [reversal, setReversal] = useState<Reversal>()
  const [pendingReversal, setPendingReversal] = useState<Reversal>()
  const [reversalError, setReversalError] = useState("")
  const [notice, setNotice] = useState("")
  const detail = useQuery({
    queryKey: ["ai-wallet", userId],
    enabled: !!userId,
    queryFn: ({ signal }) =>
      api<WalletDetail>(walletEndpoint(userId), { signal }),
  })
  const data = detail.error ? undefined : detail.data
  const wallet = data?.wallet
  const writeBlocked = detail.isFetching || !!pendingGrant || !!pendingReversal

  function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const id = String(
      new FormData(event.currentTarget).get("userId") ?? ""
    ).trim()
    setNotice("")
    setReversalError("")
    if (id === userId && id) void detail.refetch()
    else setUserId(id)
  }

  function reviewGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!wallet || writeBlocked) return
    const points = pointAmount(new FormData(event.currentTarget))
    if (validPoints(points))
      setGrant({ userId, points, requestId: crypto.randomUUID() })
  }

  function reviewReversal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!data || writeBlocked) return
    setNotice("")
    setReversalError("")
    const form = new FormData(event.currentTarget)
    const grantId = String(form.get("grantId") ?? "")
      .trim()
      .toLowerCase()
    const points = pointAmount(form)
    if (!ledgerId.test(grantId) || !validPoints(points)) {
      setReversalError("请输入完整的原人工发放流水 ID 和有效的整数点数。")
      return
    }
    const row = data.ledger.find((entry) => entry.id === grantId)
    if (
      row &&
      (row.entryType !== "purchase_grant" ||
        points * data.wallet.unitScale > row.purchasedDelta)
    ) {
      setReversalError("流水不是购买点发放，或冲正点数超过原发放点数。")
      return
    }
    setReversal({ userId, grantId, points })
  }

  function refreshWallet(account: string) {
    void client.invalidateQueries({ queryKey: ["ai-wallet", account] })
    void client.invalidateQueries({ queryKey: ["audit"] })
  }

  async function submitReversal({
    userId: account,
    grantId,
    points,
  }: Reversal) {
    try {
      const entry = await api<WalletDetail["ledger"][number]>(
        `${walletEndpoint(account)}/reversals`,
        {
          method: "POST",
          body: { grantId, points },
        }
      )
      setPendingReversal(undefined)
      setNotice(`已确认冲正 ${points} 点。冲正流水 ID：${entry.id}`)
      refreshWallet(account)
    } catch (error) {
      if (isUnknown(error)) {
        setPendingReversal({ userId: account, grantId, points })
        throw new Error(
          "冲正结果尚未确认；请重试原请求，不要更改流水 ID 或点数。",
          { cause: error }
        )
      }
      if (error instanceof ApiError && error.status === 409) {
        setPendingReversal(undefined)
        refreshWallet(account)
        throw new Error(
          "无法冲正：不是可冲正的人工发放、已按其他金额冲正，或可确认未消费的余额不足。请核对流水与审计。",
          { cause: error }
        )
      }
      throw error
    }
  }

  return (
    <section className="data-panel mb-5">
      <div className="panel-heading">
        <h2>查询账号钱包</h2>
      </div>
      <form className="filter-form filter-row" onSubmit={lookup}>
        <Field label="账号 ID" className="field-wide">
          <input name="userId" autoComplete="off" required maxLength={128} />
        </Field>
        <Button type="submit">查询钱包</Button>
      </form>
      {userId && (
        <QueryState
          pending={detail.isPending}
          error={detail.error}
          retry={detail.refetch}
        />
      )}
      {data && wallet && (
        <>
          <div className="space-y-4 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold break-all">
                查询结果 · {userId}
              </h3>
              <Badge tone={wallet.eligible ? "positive" : "neutral"}>
                {wallet.eligible ? "有效 Pro+" : "无有效 Pro+"}
              </Badge>
            </div>
            <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {(
                [
                  ["本期赠点余额", wallet.giftUnits],
                  ["购买点余额", wallet.purchasedUnits],
                  ["已预留赠点", wallet.reservedGiftUnits],
                  ["已预留购买点", wallet.reservedPurchasedUnits],
                ] as const
              ).map(([label, value]) => (
                <div
                  key={label}
                  className="rounded-lg border bg-muted/40 p-3.5"
                >
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1.5 text-lg font-semibold tabular-nums">
                    {formatPoints(value, wallet.unitScale)} 点
                  </dd>
                </div>
              ))}
            </dl>
            {wallet.period && (
              <p className="text-xs text-muted-foreground tabular-nums">
                月赠点周期：{dateTime(wallet.period.startsAt)} 至{" "}
                {dateTime(wallet.period.endsAt)} · 发放{" "}
                {formatPoints(wallet.period.grantedUnits, wallet.unitScale)} 点
              </p>
            )}
          </div>
          <form
            className="filter-form filter-row"
            key={userId}
            onSubmit={reviewGrant}
          >
            <PointsField />
            <Button type="submit" disabled={writeBlocked}>
              人工发放
            </Button>
          </form>
          {!data.ledger.length ? (
            <p className="p-5 text-sm text-muted-foreground">暂无点数流水</p>
          ) : (
            <div className="table-scroll">
              <table aria-label="最近 100 条点数流水">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>类型</th>
                    <th className="col-num">赠点变动</th>
                    <th className="col-num">购买点变动</th>
                    <th>流水 ID</th>
                  </tr>
                </thead>
                <tbody>
                  {data.ledger.map((row) => (
                    <tr key={row.id}>
                      <td className="tabular-nums">
                        {dateTime(row.createdAt)}
                      </td>
                      <td>
                        {row.entryType} · {row.category}
                      </td>
                      <td className="col-num tabular-nums">
                        {formatPoints(row.giftDelta, wallet.unitScale)}
                      </td>
                      <td className="col-num tabular-nums">
                        {formatPoints(row.purchasedDelta, wallet.unitScale)}
                      </td>
                      <td className="mono wrap-anywhere">{row.id}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <details className="border-t p-5">
            <summary className="cursor-pointer text-sm font-medium">
              追加人工发放冲正
            </summary>
            <p className="mt-3 text-sm text-muted-foreground">
              请在操作审计中查询
              ai_wallet.purchase_granted，并与账号钱包核对目标流水
              ID。钱包流水本身不区分人工发放和点数码入账。每笔人工发放仅可冲正一次，部分冲正后也不能再次冲正。
            </p>
            <form
              key={userId}
              className="filter-row mt-3"
              onSubmit={reviewReversal}
            >
              <Field label="原人工发放流水 ID" className="field-wide">
                <input
                  name="grantId"
                  autoComplete="off"
                  required
                  maxLength={36}
                />
              </Field>
              <PointsField label="冲正点数" />
              <Button type="submit" variant="outline" disabled={writeBlocked}>
                核对冲正
              </Button>
            </form>
            {reversalError && (
              <p role="alert" className="error-message">
                {reversalError}
              </p>
            )}
          </details>
        </>
      )}
      {notice && (
        <p role="status" className="p-5 text-sm break-all">
          {notice}
        </p>
      )}
      {pendingGrant && !grant && (
        <div className="space-y-2 p-5">
          <p role="alert" className="error-message break-all">
            账号 {pendingGrant.userId} 的 {pendingGrant.points}{" "}
            点发放结果尚未确认。请重试原请求核对，避免重复发放。
          </p>
          <Button
            variant="outline"
            onClick={() => {
              setUserId(pendingGrant.userId)
              setGrant(pendingGrant)
            }}
          >
            重试原发放请求
          </Button>
        </div>
      )}
      {grant && (
        <ConfirmAction
          action={{
            title: "确认人工发放购买点",
            description: `向账号 ${grant.userId} 发放 ${grant.points} 点。该操作记录审计，不构成付款记录。`,
            label: "确认发放",
            run: async () => {
              try {
                await api(`${walletEndpoint(grant.userId)}/grants`, {
                  method: "POST",
                  body: { points: grant.points, requestId: grant.requestId },
                })
              } catch (error) {
                if (isUnknown(error)) {
                  setPendingGrant(grant)
                  throw new Error(
                    "发放结果尚未确认；可重试原请求，服务端不会重复入账。",
                    { cause: error }
                  )
                }
                throw error
              }
            },
          }}
          onClose={() => setGrant(undefined)}
          onSuccess={() => {
            setPendingGrant(undefined)
            setNotice("购买点已发放。")
            refreshWallet(grant.userId)
          }}
        />
      )}
      {pendingReversal && !reversal && (
        <div className="space-y-2 p-5">
          <p role="alert" className="error-message break-all">
            账号 {pendingReversal.userId} 的流水 {pendingReversal.grantId}，冲正{" "}
            {pendingReversal.points} 点的结果尚未确认。请重试原请求核对。
          </p>
          <Button
            variant="outline"
            onClick={() => {
              setUserId(pendingReversal.userId)
              setReversal(pendingReversal)
            }}
          >
            重试原冲正请求
          </Button>
        </div>
      )}
      {reversal && (
        <ConfirmAction
          action={{
            title: "确认追加购买点冲正",
            description: `账号 ${reversal.userId}，原人工发放流水 ${reversal.grantId}：扣回 ${reversal.points} 点。只追加审计和冲正流水，不修改原记录，也不退款。服务端仅允许扣回可确认未消费的购买点；每笔人工发放仅可冲正一次。`,
            label: pendingReversal ? "重试冲正" : "确认冲正",
            danger: true,
            run: () => submitReversal(reversal),
          }}
          onClose={() => setReversal(undefined)}
          onSuccess={() => undefined}
        />
      )}
    </section>
  )
}

function PurchaseCodes() {
  const client = useQueryClient()
  const codes = useQuery({
    queryKey: codeKey,
    queryFn: ({ signal }) => api<PurchaseCode[]>(codeEndpoint, { signal }),
  })
  const [issuing, setIssuing] = useState(false)
  const [created, setCreated] = useState("")
  const [action, setAction] = useState<Action>()
  function reload() {
    void codes.refetch()
    void client.invalidateQueries({ queryKey: ["audit"] })
  }
  return (
    <section className="data-panel">
      <div className="panel-heading flex-wrap">
        <h2>AI 点数兑换码</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={codes.isFetching}
            onClick={() => void codes.refetch()}
          >
            刷新点数码
          </Button>
          <Button size="sm" onClick={() => setIssuing(true)}>
            发行点数码
          </Button>
        </div>
      </div>
      <QueryState
        pending={codes.isPending}
        error={codes.error}
        retry={codes.refetch}
        empty={codes.data?.length === 0}
      />
      {codes.data && !codes.error && codes.data.length > 0 && (
        <div className="table-scroll">
          <table aria-label="最近 100 个点数码">
            <thead>
              <tr>
                <th>尾号</th>
                <th className="col-num">购买点数</th>
                <th>状态</th>
                <th>发行时间</th>
                <th>有效期至</th>
                <th className="col-actions">操作</th>
              </tr>
            </thead>
            <tbody>
              {codes.data.map((row) => (
                <tr key={row.id}>
                  <td className="mono">•••• {row.suffix}</td>
                  <td className="col-num tabular-nums">
                    {formatPoints(row.units, 500)}
                  </td>
                  <td>
                    <Badge
                      tone={
                        row.status === "active"
                          ? "positive"
                          : row.status === "disabled"
                            ? "danger"
                            : "neutral"
                      }
                    >
                      {codeStatuses[row.status]}
                    </Badge>
                  </td>
                  <td className="tabular-nums">{dateTime(row.createdAt)}</td>
                  <td className="tabular-nums">
                    {row.expiresAt ? dateTime(row.expiresAt) : "不限"}
                  </td>
                  <td className="col-actions">
                    {row.status === "active" && (
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={`停用尾号 ${row.suffix} 的点数码`}
                        onClick={() =>
                          setAction({
                            title: "停用点数码",
                            description: `尾号 ${row.suffix} 的点数码将无法核销，该操作记录审计。`,
                            label: "确认停用",
                            danger: true,
                            run: () =>
                              api(
                                `${codeEndpoint}/${encodeURIComponent(row.id)}/disable`,
                                { method: "PATCH" }
                              ),
                          })
                        }
                      >
                        停用
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {issuing && (
        <IssueCode
          onClose={() => setIssuing(false)}
          onIssue={(code) => {
            setIssuing(false)
            setCreated(code)
            reload()
          }}
          onUnknown={reload}
        />
      )}
      {action && (
        <ConfirmAction
          action={action}
          onClose={() => setAction(undefined)}
          onSuccess={reload}
        />
      )}
      {created && (
        <Modal
          title="点数码已发行"
          description="原文仅显示这一次。请保存到安全位置，关闭后无法再次查看。"
          onClose={() => setCreated("")}
        >
          <div className="generated-codes">
            <code>{created}</code>
          </div>
          <div className="modal-footer">
            <Button onClick={() => setCreated("")}>已保存，关闭</Button>
          </div>
        </Modal>
      )}
    </section>
  )
}

function IssueCode({
  onClose,
  onIssue,
  onUnknown,
}: {
  onClose: () => void
  onIssue: (code: string) => void
  onUnknown: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState("")
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || unknown) return
    const form = new FormData(event.currentTarget)
    const points = pointAmount(form)
    if (!validPoints(points)) return
    const expiry = String(form.get("expiry") ?? "")
    const expiresAt = expiry ? new Date(expiry) : undefined
    if (
      expiresAt &&
      (!Number.isFinite(expiresAt.getTime()) ||
        expiresAt.getTime() <= Date.now())
    ) {
      setError("请选择未来时间，或留空表示不限。")
      return
    }
    setBusy(true)
    setError("")
    try {
      const result = await api<PurchaseCode & { code: string }>(codeEndpoint, {
        method: "POST",
        body: {
          points,
          ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
        },
      })
      onIssue(result.code)
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        (cause.status === 0 || cause.status >= 500)
      ) {
        setUnknown(true)
        onUnknown()
        setError(
          "发行结果尚未确认。请关闭后核对列表，不要直接重复发行；无法取回原文的码可先停用。"
        )
      } else
        setError(cause instanceof Error ? cause.message : "发行失败，请重试。")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title="发行点数码"
      description="一次性兑换购买点；发行记录审计。有效期按本机时区填写，留空表示不限。"
      onClose={onClose}
      busy={busy}
    >
      <form onSubmit={submit}>
        <fieldset disabled={busy || unknown} className="space-y-4">
          <PointsField />
          <Field label="有效期至">
            <input name="expiry" type="datetime-local" />
          </Field>
        </fieldset>
        {error && (
          <p role="alert" className="error-message">
            {error}
          </p>
        )}
        <div className="modal-footer">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onClose}
          >
            {unknown ? "关闭" : "取消"}
          </Button>
          <Button type="submit" disabled={busy || unknown}>
            确认发行
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function AiWalletPage() {
  return (
    <>
      <PageHeading
        title="AI 点数钱包"
        description="按账号查询余额与近期流水，人工发放或冲正购买点，管理 AI 点数兑换码。"
      />
      <AccountWallet />
      <PurchaseCodes />
    </>
  )
}
