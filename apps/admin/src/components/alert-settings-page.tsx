import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Activity,
  BellRing,
  Plus,
  RefreshCw,
  Send,
  Trash2,
} from "lucide-react"
import { useState, type FormEvent } from "react"
import type {
  AlertChannelKind,
  AlertConfigDraft,
  AlertConfigView,
  AlertMinLevel,
} from "../../../api/src/routes/ops-alerts/model"
import { api, dateTime } from "@/lib/api"
import {
  Badge,
  ConfirmAction,
  Field,
  PageHeading,
  QueryState,
} from "./admin-ui"
import { Button } from "./ui/button"

const CHANNEL_KIND_OPTIONS: Array<{
  value: AlertChannelKind
  label: string
  webhookPlaceholder?: string
  hasSignSecret?: boolean
  hasAuthHeader?: boolean
}> = [
  {
    value: "feishu",
    label: "飞书机器人",
    webhookPlaceholder: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
    hasSignSecret: true,
  },
  {
    value: "dingtalk",
    label: "钉钉机器人",
    webhookPlaceholder: "https://oapi.dingtalk.com/robot/send?access_token=...",
    hasSignSecret: true,
  },
  {
    value: "wecom",
    label: "企业微信机器人",
    webhookPlaceholder:
      "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...",
  },
  {
    value: "telegram",
    label: "Telegram Bot",
  },
  {
    value: "discord",
    label: "Discord Webhook",
    webhookPlaceholder: "https://discord.com/api/webhooks/...",
  },
  {
    value: "slack",
    label: "Slack Webhook",
    webhookPlaceholder: "https://hooks.slack.com/services/...",
  },
  {
    value: "webhook",
    label: "自定义 Webhook",
    webhookPlaceholder: "https://example.com/hooks/folinel-alerts",
    hasAuthHeader: true,
  },
  {
    value: "email",
    label: "邮件通知（SMTP）",
  },
]

const KIND_LABELS: Record<AlertChannelKind, string> = Object.fromEntries(
  CHANNEL_KIND_OPTIONS.map((item) => [item.value, item.label])
) as Record<AlertChannelKind, string>

type ChannelRow = AlertConfigView["channels"][number]

function levelBadge(level: "ok" | "warn" | "crit") {
  if (level === "ok") return <Badge tone="positive">正常</Badge>
  if (level === "warn") return <Badge tone="warning">警告</Badge>
  return <Badge tone="danger">严重</Badge>
}

function formatEpochSec(sec: number) {
  return dateTime(new Date(sec * 1000).toISOString())
}

export function AlertSettingsPage() {
  const queryKey = ["/ops/alerts"]
  const client = useQueryClient()
  const [edited, setEdited] = useState<ChannelRow[]>()
  const [reset, setReset] = useState(0)
  const [draft, setDraft] = useState<AlertConfigDraft>()
  const [notice, setNotice] = useState("")
  const [noticeTone, setNoticeTone] = useState<"info" | "error">("info")
  const [testingId, setTestingId] = useState("")

  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api<AlertConfigView>("/ops/alerts", { signal }),
    enabled: !edited && !testingId,
    staleTime: 0,
    refetchInterval: 30_000,
  })

  const data = query.data
  if (!data) {
    return (
      <QueryState
        pending={query.isPending}
        error={query.error}
        retry={query.refetch}
      />
    )
  }

  const savedChannels = data.channels
  const rows: ChannelRow[] = edited ?? savedChannels
  const revision = data.revision
  function edit(next: ChannelRow[]) {
    setEdited(next)
    setNotice("")
  }

  function updateRowKind(id: string, kind: AlertChannelKind) {
    edit(
      rows.map((row) =>
        row.id === id
          ? {
              ...row,
              kind,
              secretConfigured: kind === "email",
              signSecretConfigured: false,
              authHeaderConfigured: false,
              webhookHint: null,
            }
          : row
      )
    )
  }

  function handleReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setNotice("")
    const form = new FormData(event.currentTarget)
    const enabled = form.has("global-enabled")
    const notifyRecovery = form.has("notify-recovery")
    const cooldownSeconds = Number(form.get("cooldown-seconds"))

    if (
      !Number.isInteger(cooldownSeconds) ||
      cooldownSeconds < 60 ||
      cooldownSeconds > 86400
    ) {
      setNoticeTone("error")
      setNotice("静默冷却时间须为 60–86400 之间的整数秒。")
      return
    }

    const channels: AlertConfigDraft["channels"] = []
    for (const row of rows) {
      const read = (key: string) =>
        String(form.get(`${row.id}-${key}`) ?? "").trim()
      const name = read("name")
      const kind = (read("kind") || row.kind) as AlertChannelKind
      const minLevel = (read("minLevel") || row.minLevel) as AlertMinLevel
      const channelEnabled = form.has(`${row.id}-enabled`)
      const saved = savedChannels.find(
        (c) => c.id === row.id && c.kind === kind
      )

      if (!name) {
        setNoticeTone("error")
        setNotice("请为所有告警渠道填写名称。")
        return
      }

      if (kind === "email") {
        const recipientsRaw = read("recipients")
        const recipients = recipientsRaw
          .split(/[\n,;，；\s]+/)
          .map((item) => item.trim())
          .filter(Boolean)
        if (recipients.length === 0) {
          setNoticeTone("error")
          setNotice(`邮件渠道「${name}」至少需要填写一个收件邮箱。`)
          return
        }
        channels.push({
          id: row.id,
          name,
          kind,
          enabled: channelEnabled,
          minLevel,
          recipients,
        })
      } else if (kind === "telegram") {
        const chatId = read("chatId")
        const botToken = read("botToken")
        const apiBaseUrl = read("apiBaseUrl")
        if (!chatId) {
          setNoticeTone("error")
          setNotice(`Telegram 渠道「${name}」必须填写 Chat ID。`)
          return
        }
        if (!botToken && !saved?.secretConfigured) {
          setNoticeTone("error")
          setNotice(`Telegram 渠道「${name}」必须填写 Bot Token。`)
          return
        }
        channels.push({
          id: row.id,
          name,
          kind,
          enabled: channelEnabled,
          minLevel,
          chatId,
          ...(apiBaseUrl ? { apiBaseUrl } : {}),
          ...(botToken ? { botToken } : {}),
        })
      } else {
        const webhookUrl = read("webhookUrl")
        if (!webhookUrl && !saved?.secretConfigured) {
          setNoticeTone("error")
          setNotice(`渠道「${name}」必须填写 HTTPS Webhook 地址。`)
          return
        }
        const signSecret = read("signSecret")
        const clearSignSecret = form.has(`${row.id}-clearSignSecret`)
        const authHeader = read("authHeader")
        const clearAuthHeader = form.has(`${row.id}-clearAuthHeader`)

        channels.push({
          id: row.id,
          name,
          kind,
          enabled: channelEnabled,
          minLevel,
          ...(webhookUrl ? { webhookUrl } : {}),
          ...(kind === "feishu" || kind === "dingtalk"
            ? {
                ...(signSecret ? { signSecret } : {}),
                ...(clearSignSecret ? { clearSignSecret: true } : {}),
              }
            : {}),
          ...(kind === "webhook"
            ? {
                ...(authHeader ? { authHeader } : {}),
                ...(clearAuthHeader ? { clearAuthHeader: true } : {}),
              }
            : {}),
        })
      }
    }

    setDraft({
      revision,
      enabled,
      cooldownSeconds,
      notifyRecovery,
      channels,
    })
  }

  async function handleTest(row: ChannelRow) {
    setTestingId(row.id)
    setNotice("")
    try {
      const result = await api<{
        channelId: string
        kind: AlertChannelKind
        latencyMs: number
        deliveredAt: string
      }>(`/ops/alerts/channels/${row.id}/test`, {
        method: "POST",
        timeoutMs: 20_000,
      })
      setNoticeTone("info")
      setNotice(
        `渠道「${row.name}」测试通知已送达（${KIND_LABELS[result.kind]}，耗时 ${result.latencyMs} ms，${dateTime(result.deliveredAt)}）。`
      )
    } catch (error) {
      setNoticeTone("error")
      setNotice(error instanceof Error ? error.message : "测试告警发送失败。")
    } finally {
      setTestingId("")
    }
  }

  return (
    <>
      <PageHeading
        title="运维告警通知"
        description="配置多平台服务器巡检与异地备份失败通知渠道。独立主机监控进程会读取同步后的运行时配置，即使 API 故障也能继续告警。"
        action={
          <Badge tone={data.enabled ? "positive" : "neutral"}>
            {data.enabled ? "告警已启用" : "告警已暂停"} · 修订 {revision}
          </Badge>
        }
      />

      <section className="data-panel mb-5">
        <div className="panel-heading">
          <div>
            <Activity size={17} />
            <h2>最近主机巡检状态</h2>
            {data.monitorStatus ? (
              levelBadge(data.monitorStatus.level)
            ) : (
              <Badge>暂无巡检记录</Badge>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={Boolean(edited) || query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw
              size={14}
              className={query.isFetching ? "loading-icon" : undefined}
            />
            刷新状态
          </Button>
        </div>
        {data.monitorStatus ? (
          <div>
            <div className="stat-strip">
              <div className="stat-item">
                <span className="stat-item-label">巡检时间</span>
                <strong className="stat-item-value tabular-nums">
                  {formatEpochSec(data.monitorStatus.time)}
                </strong>
              </div>
              <div className="stat-item">
                <span className="stat-item-label">活跃告警</span>
                <strong className="stat-item-value tabular-nums">
                  {data.monitorStatus.alerts.length} 项
                </strong>
              </div>
              <div className="stat-item">
                <span className="stat-item-label">服务端 SMTP</span>
                <strong className="stat-item-value">
                  {data.smtpConfigured ? "已配置" : "未配置"}
                </strong>
              </div>
            </div>
            {(data.monitorStatus.alerts.length > 0 ||
              (data.monitorStatus.notifications &&
                data.monitorStatus.notifications.length > 0)) && (
              <div className="space-y-3 border-t px-4 py-3.5 text-sm sm:px-5">
                {data.monitorStatus.alerts.length > 0 && (
                  <ul className="space-y-1.5 rounded-lg border bg-muted/30 p-3 text-xs">
                    {data.monitorStatus.alerts.map((item, idx) => (
                      <li
                        key={`${item.code}-${idx}`}
                        className="flex flex-wrap items-center gap-2"
                      >
                        {levelBadge(item.level)}
                        <code className="inline-code">{item.code}</code>
                        <span>{item.message}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {data.monitorStatus.notifications &&
                  data.monitorStatus.notifications.length > 0 && (
                    <div className="text-xs leading-relaxed text-muted-foreground">
                      最近投递：
                      {data.monitorStatus.notifications
                        .map(
                          (n) =>
                            `${n.name}(${n.sent ? "已发" : n.error ? `失败:${n.error}` : n.reason || "跳过"})`
                        )
                        .join(" · ")}
                    </div>
                  )}
              </div>
            )}
          </div>
        ) : (
          <div className="p-4 text-sm text-muted-foreground sm:p-5">
            尚未检测到主机定时巡检脚本（
            <code className="inline-code">lateron-monitor.timer</code>
            ）写入状态文件。服务部署并启动定时器后，每 5 分钟会自动刷新一次。
          </div>
        )}
      </section>

      {notice && (
        <p
          role={noticeTone === "error" ? "alert" : "status"}
          className={noticeTone === "error" ? "error-banner" : "status-banner"}
        >
          {notice}
        </p>
      )}

      <form
        autoComplete="off"
        onSubmit={handleReview}
        onChange={() => {
          if (!edited) edit(rows)
        }}
      >
        <fieldset
          key={`${revision}:${reset}`}
          className="min-w-0"
          disabled={Boolean(draft) || Boolean(testingId) || query.isFetching}
        >
          <section className="data-panel mb-5">
            <div className="panel-heading">
              <div>
                <BellRing size={17} />
                <h2>全局告警策略</h2>
              </div>
            </div>
            <div className="form-grid items-center p-4 sm:p-5">
              <label className="check-field">
                <input
                  type="checkbox"
                  name="global-enabled"
                  defaultChecked={data.enabled}
                />
                启用多平台告警通知
              </label>
              <label className="check-field">
                <input
                  type="checkbox"
                  name="notify-recovery"
                  defaultChecked={data.notifyRecovery}
                />
                异常恢复正常时发送恢复通知
              </label>
              <Field label="重复告警静默冷却（秒，60–86400）">
                <input
                  type="number"
                  name="cooldown-seconds"
                  required
                  min={60}
                  max={86400}
                  defaultValue={data.cooldownSeconds}
                />
              </Field>
              <p className="full-width text-xs leading-6 text-muted-foreground">
                同一异常持续触发时，冷却窗口内不重复刷屏；当告警级别升级或新异常出现时立即推送。
              </p>
            </div>
          </section>

          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-[15px] font-semibold tabular-nums">
              告警渠道 · {rows.length} / 12
            </h2>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={rows.length >= 12}
              onClick={() =>
                edit([
                  ...rows,
                  {
                    id: crypto.randomUUID(),
                    name: "",
                    kind: "feishu",
                    enabled: true,
                    minLevel: "warn",
                    chatId: null,
                    apiBaseUrl: null,
                    recipients: [],
                    webhookHint: null,
                    secretConfigured: false,
                    signSecretConfigured: false,
                    authHeaderConfigured: false,
                  },
                ])
              }
            >
              <Plus size={15} />
              添加渠道
            </Button>
          </div>

          {rows.length === 0 && (
            <p className="data-panel mb-5 p-6 text-center text-sm text-muted-foreground">
              尚未添加任何告警渠道。支持飞书、钉钉、企业微信、Telegram、Discord、Slack、自定义
              Webhook 及邮件通知。
            </p>
          )}

          {rows.map((row, index) => {
            const saved = data.channels.find(
              (c) => c.id === row.id && c.kind === row.kind
            )
            const kindMeta = CHANNEL_KIND_OPTIONS.find(
              (item) => item.value === row.kind
            )
            return (
              <section className="data-panel mb-4" key={row.id}>
                <div className="panel-heading">
                  <div>
                    <h2>
                      渠道 #{index + 1} · {KIND_LABELS[row.kind]}
                    </h2>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        name={`${row.id}-enabled`}
                        defaultChecked={row.enabled}
                      />
                      启用
                    </label>
                    {row.kind === "email" && !data.smtpConfigured && (
                      <Badge tone="danger">服务端未配置 SMTP</Badge>
                    )}
                    {saved && row.secretConfigured && (
                      <Badge tone="positive">密钥已加密保存</Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {saved && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={Boolean(edited) || Boolean(testingId)}
                        title={
                          edited ? "请先保存或撤销当前修改后再测试" : undefined
                        }
                        onClick={() => void handleTest(row)}
                      >
                        <Send size={14} />
                        {testingId === row.id ? "发送中…" : "发送测试"}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        edit(rows.filter((item) => item.id !== row.id))
                      }
                    >
                      <Trash2 size={14} />
                      删除
                    </Button>
                  </div>
                </div>

                <div className="form-grid p-4 sm:p-5">
                  <Field label="渠道名称">
                    <input
                      name={`${row.id}-name`}
                      required
                      maxLength={80}
                      defaultValue={row.name}
                      placeholder="例如：运维飞书群 / 个人 Telegram"
                    />
                  </Field>

                  <Field label="平台类型">
                    <select
                      name={`${row.id}-kind`}
                      value={row.kind}
                      onChange={(event) =>
                        updateRowKind(
                          row.id,
                          event.target.value as AlertChannelKind
                        )
                      }
                    >
                      {CHANNEL_KIND_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </Field>

                  <Field label="最低触发级别">
                    <select
                      name={`${row.id}-minLevel`}
                      defaultValue={row.minLevel}
                    >
                      <option value="warn">警告及以上（WARN + CRIT）</option>
                      <option value="crit">仅严重告警（CRIT）</option>
                    </select>
                  </Field>

                  {row.kind === "email" ? (
                    <Field
                      className="full-width"
                      label="收件邮箱（逗号或换行分隔，最多 10 个）"
                    >
                      <textarea
                        name={`${row.id}-recipients`}
                        required
                        rows={2}
                        defaultValue={row.recipients.join(", ")}
                        placeholder="ops@example.com, admin@example.com"
                      />
                    </Field>
                  ) : row.kind === "telegram" ? (
                    <>
                      <Field label="Telegram Chat ID">
                        <input
                          name={`${row.id}-chatId`}
                          required
                          maxLength={128}
                          defaultValue={row.chatId ?? ""}
                          placeholder="例如：-1001234567890 或个人数字 ID"
                        />
                      </Field>
                      <Field label="Bot Token（密文存储，不回显）">
                        <input
                          type="password"
                          name={`${row.id}-botToken`}
                          required={!saved?.secretConfigured}
                          maxLength={512}
                          placeholder={
                            saved?.secretConfigured
                              ? "已配置，留空保持不变"
                              : "123456789:AA..."
                          }
                        />
                      </Field>
                      <Field label="自定义 Bot API 地址（可选，默认官方）">
                        <input
                          type="url"
                          name={`${row.id}-apiBaseUrl`}
                          maxLength={512}
                          defaultValue={row.apiBaseUrl ?? ""}
                          placeholder="https://api.telegram.org"
                        />
                      </Field>
                    </>
                  ) : (
                    <>
                      <Field
                        label={
                          row.webhookHint
                            ? `Webhook 地址（当前：${row.webhookHint}）`
                            : "HTTPS Webhook 地址（密文存储，不回显）"
                        }
                      >
                        <input
                          type="password"
                          name={`${row.id}-webhookUrl`}
                          required={!saved?.secretConfigured}
                          maxLength={1024}
                          placeholder={
                            saved?.secretConfigured
                              ? "已加密保存，留空保持不变"
                              : kindMeta?.webhookPlaceholder ||
                                "https://..."
                          }
                        />
                      </Field>

                      {kindMeta?.hasSignSecret && (
                        <div className="space-y-2">
                          <Field label="加签密钥（可选，推荐开启机器人安全签名）">
                            <input
                              type="password"
                              name={`${row.id}-signSecret`}
                              maxLength={512}
                              placeholder={
                                saved?.signSecretConfigured
                                  ? "已配置签名密钥，留空保持不变"
                                  : "留空则不使用签名校验"
                              }
                            />
                          </Field>
                          {saved?.signSecretConfigured && (
                            <label className="flex items-center gap-2 text-xs text-muted-foreground">
                              <input
                                type="checkbox"
                                name={`${row.id}-clearSignSecret`}
                              />
                              清除已保存的签名密钥
                            </label>
                          )}
                        </div>
                      )}

                      {kindMeta?.hasAuthHeader && (
                        <div className="space-y-2">
                          <Field label="Authorization 请求头（可选）">
                            <input
                              type="password"
                              name={`${row.id}-authHeader`}
                              maxLength={512}
                              placeholder={
                                saved?.authHeaderConfigured
                                  ? "已配置 Authorization，留空保持不变"
                                  : "例如：Bearer your-secret-token"
                              }
                            />
                          </Field>
                          {saved?.authHeaderConfigured && (
                            <label className="flex items-center gap-2 text-xs text-muted-foreground">
                              <input
                                type="checkbox"
                                name={`${row.id}-clearAuthHeader`}
                              />
                              清除已保存的 Authorization 头
                            </label>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </section>
            )
          })}

          <div className="sticky-action-bar">
            <span className="sticky-action-status">
              {edited
                ? `有未保存的更改（当前共 ${rows.length} 个渠道）`
                : `已同步 · 修订 ${revision}`}
            </span>
            {edited && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setEdited(undefined)
                  setReset((value) => value + 1)
                  setNotice("")
                }}
              >
                撤销未保存修改
              </Button>
            )}
            <Button type="submit" disabled={!edited}>
              保存告警配置
            </Button>
          </div>
        </fieldset>
      </form>

      {draft && (
        <ConfirmAction
          action={{
            title: "保存运维告警配置",
            description: `即将保存修订 ${draft.revision + 1}（共 ${draft.channels.length} 个渠道，全局${draft.enabled ? "启用" : "暂停"}）并同步到主机监控运行时配置。`,
            label: "确认保存",
            run: async () => {
              const saved = await api<AlertConfigView>("/ops/alerts", {
                method: "PUT",
                body: draft,
              })
              client.setQueryData(queryKey, saved)
              setEdited(undefined)
              setReset((value) => value + 1)
              setNoticeTone("info")
              setNotice(
                `告警配置已保存（修订 ${saved.revision}）并同步至主机监控配置。`
              )
            },
          }}
          onClose={() => setDraft(undefined)}
          onSuccess={() => void query.refetch()}
        />
      )}
    </>
  )
}
