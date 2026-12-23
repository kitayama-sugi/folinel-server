import { useQuery } from "@tanstack/react-query"
import {
  Activity,
  Cpu,
  Database,
  HardDrive,
  MemoryStick,
  Network,
  Pause,
  Play,
  RefreshCw,
  Server,
} from "lucide-react"
import { useState, type ReactNode } from "react"
import {
  Area,
  AreaChart,
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import type {
  MetricsRange,
  MonitorServiceSnapshot,
  OpsMetricsOutput,
} from "../../../api/src/routes/ops-metrics/model"
import { api, dateTime, queryString } from "@/lib/api"
import { Badge, PageHeading, QueryState } from "./admin-ui"
import { Button } from "./ui/button"

const RANGE_OPTIONS: Array<{ value: MetricsRange; label: string }> = [
  { value: "1h", label: "1 小时" },
  { value: "6h", label: "6 小时" },
  { value: "24h", label: "24 小时" },
  { value: "7d", label: "7 天" },
]

const SERVICE_LABELS: Record<string, string> = {
  "lateron.service": "API 服务（Elysia / Bun）",
  "lateron-crdt.service": "CRDT 同步服务（Dart）",
  "caddy.service": "Caddy 反向代理",
}

const CHART_COLORS = {
  emerald: "#10b981",
  teal: "#14b8a6",
  blue: "#3b82f6",
  indigo: "#6366f1",
  violet: "#8b5cf6",
  amber: "#f59e0b",
  orange: "#f97316",
  rose: "#ef4444",
  cyan: "#06b6d4",
  slate: "#64748b",
} as const

function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return "—"
  }
  const abs = Math.abs(bytes)
  if (abs < 1024) return `${Math.round(bytes)} B`
  const units = ["KiB", "MiB", "GiB", "TiB"]
  let value = bytes / 1024
  let idx = 0
  while (Math.abs(value) >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value.toFixed(digits)} ${units[idx]}`
}

function formatRate(bps: number): string {
  return `${formatBytes(bps, 1)}/s`
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—"
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const mins = Math.floor((seconds % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${mins} 分钟`
  return `${mins} 分钟`
}

function formatAxisTime(tsSec: number, range: MetricsRange): string {
  const date = new Date(tsSec * 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  if (range === "7d") {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:00`
  }
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatTooltipTime(tsSec: number): string {
  const date = new Date(tsSec * 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function levelBadge(level: "ok" | "warn" | "crit") {
  if (level === "ok") return <Badge tone="positive">健康</Badge>
  if (level === "warn") return <Badge tone="accent">警告</Badge>
  return <Badge tone="danger">严重</Badge>
}

interface TooltipPayloadItem {
  dataKey?: string | number
  name?: string | number
  value?: number | string | ReadonlyArray<number | string>
  color?: string
}

function MetricTooltip({
  active,
  payload,
  label,
  formatter,
}: {
  active?: boolean
  payload?: ReadonlyArray<TooltipPayloadItem>
  label?: number | string
  formatter: (value: number, dataKey: string) => string
}) {
  if (!active || !payload || payload.length === 0) return null
  const ts = typeof label === "number" ? label : Number(label)
  return (
    <div
      style={{
        backgroundColor: "var(--popover)",
        color: "var(--popover-foreground)",
        border: "1px solid var(--border)",
        borderRadius: 8,
        padding: "10px 12px",
        fontSize: 12,
        boxShadow: "0 8px 24px rgba(0,0,0,0.14)",
        minWidth: 180,
      }}
    >
      <div
        className="mono"
        style={{
          color: "var(--muted-foreground)",
          marginBottom: 6,
          paddingBottom: 5,
          borderBottom: "1px solid var(--border)",
        }}
      >
        {Number.isFinite(ts) ? formatTooltipTime(ts) : String(label ?? "")}
      </div>
      <div style={{ display: "grid", gap: 4 }}>
        {payload.map((entry, idx) => {
          const rawVal = Array.isArray(entry.value)
            ? entry.value[0]
            : entry.value
          const numVal = typeof rawVal === "number" ? rawVal : Number(rawVal)
          const key = String(entry.dataKey ?? idx)
          return (
            <div
              key={`${key}-${idx}`}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 14,
              }}
            >
              <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    backgroundColor: entry.color ?? CHART_COLORS.emerald,
                    display: "inline-block",
                    flexShrink: 0,
                  }}
                />
                <span>{String(entry.name ?? key)}</span>
              </span>
              <strong className="mono">
                {Number.isFinite(numVal) ? formatter(numVal, key) : "—"}
              </strong>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function ChartCard({
  title,
  subtitle,
  children,
}: {
  title: string
  subtitle?: string
  children: ReactNode
}) {
  return (
    <section className="data-panel">
      <div className="panel-heading" style={{ minHeight: 54, padding: "12px 18px" }}>
        <div>
          <h2 style={{ fontSize: 14 }}>{title}</h2>
        </div>
        {subtitle && <span className="mono">{subtitle}</span>}
      </div>
      <div style={{ padding: "14px 12px 10px 4px", height: 260 }}>
        {children}
      </div>
    </section>
  )
}

function KpiCard({
  icon,
  label,
  value,
  sub,
  tone,
}: {
  icon: ReactNode
  label: string
  value: string
  sub: string
  tone?: "positive" | "accent" | "danger"
}) {
  const accentColor =
    tone === "danger"
      ? "var(--destructive)"
      : tone === "accent"
        ? "#d97706"
        : "var(--primary)"
  return (
    <div
      className="data-panel"
      style={{
        padding: "16px 18px",
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          color: "var(--muted-foreground)",
          fontSize: 12,
        }}
      >
        <span>{label}</span>
        <span style={{ color: accentColor }}>{icon}</span>
      </div>
      <div
        className="mono"
        style={{
          fontSize: 22,
          fontWeight: 650,
          letterSpacing: "-0.4px",
          color: tone === "danger" ? "var(--destructive)" : "var(--foreground)",
        }}
      >
        {value}
      </div>
      <div className="muted" style={{ fontSize: 11, lineHeight: 1.5 }}>
        {sub}
      </div>
    </div>
  )
}

const AXIS_TICK = { fontSize: 11, fill: "var(--muted-foreground)" } as const
const LEGEND_STYLE = { fontSize: 11, paddingTop: 6 } as const

export function MetricsPage() {
  const [range, setRange] = useState<MetricsRange>("1h")
  const [autoRefresh, setAutoRefresh] = useState(true)

  const query = useQuery({
    queryKey: ["/ops/metrics", range],
    queryFn: ({ signal }) =>
      api<OpsMetricsOutput>(`/ops/metrics${queryString({ range })}`, {
        signal,
      }),
    staleTime: 10_000,
    refetchInterval: autoRefresh ? 30_000 : false,
  })

  const headerActions = (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 8,
      }}
    >
      <div
        role="group"
        aria-label="时间范围"
        style={{
          display: "inline-flex",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--card)",
          padding: 3,
          gap: 2,
        }}
      >
        {RANGE_OPTIONS.map((opt) => (
          <Button
            key={opt.value}
            type="button"
            size="sm"
            variant={range === opt.value ? "default" : "ghost"}
            onClick={() => setRange(opt.value)}
            style={{ height: 28, padding: "0 10px", fontSize: 12 }}
          >
            {opt.label}
          </Button>
        ))}
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setAutoRefresh((v) => !v)}
      >
        {autoRefresh ? <Pause size={14} /> : <Play size={14} />}
        {autoRefresh ? "自动刷新 30s" : "已暂停刷新"}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        <RefreshCw
          size={14}
          className={query.isFetching ? "loading-icon" : undefined}
        />
        刷新
      </Button>
    </div>
  )

  if (!query.data) {
    return (
      <>
        <PageHeading
          title="资源监控"
          description="全维度采集宿主机 CPU、内存、磁盘 I/O、网络、核心服务进程与业务延迟。"
          action={headerActions}
        />
        <QueryState
          pending={query.isPending}
          error={query.error}
          retry={query.refetch}
        />
      </>
    )
  }

  const data = query.data
  if (!data.available || !data.latest) {
    return (
      <>
        <PageHeading
          title="资源监控"
          description="全维度采集宿主机 CPU、内存、磁盘 I/O、网络、核心服务进程与业务延迟。"
          action={headerActions}
        />
        <section className="data-panel">
          <div className="empty-state">
            <Activity size={28} />
            <p>暂无监控历史数据</p>
            <span>
              请确认宿主机已启用 lateron-monitor.timer（每分钟采样）并已生成
              monitor-history.json。
            </span>
            <Button variant="outline" onClick={() => void query.refetch()}>
              重新检查
            </Button>
          </div>
        </section>
      </>
    )
  }

  const { host, latest, points } = data
  const p = latest.point
  const servicesList: Array<[string, MonitorServiceSnapshot]> = Object.entries(
    latest.services
  )

  const cpuTone =
    p.cpuTotal >= 90 ? "danger" : p.cpuTotal >= 75 ? "accent" : "positive"
  const memTone =
    p.memUsedPercent >= 90
      ? "danger"
      : p.memUsedPercent >= 80
        ? "accent"
        : "positive"
  const diskTone =
    latest.storage.diskUsedPercent >= 90
      ? "danger"
      : latest.storage.diskUsedPercent >= 80
        ? "accent"
        : "positive"
  const sseTone =
    p.sseRatio >= 0.9 ? "danger" : p.sseRatio >= 0.75 ? "accent" : "positive"
  const httpTone =
    latest.caddyWindow5m.status5xx > 0
      ? "danger"
      : latest.caddyWindow5m.status429 > 5
        ? "accent"
        : "positive"

  const tickFormatter = (value: number) => formatAxisTime(value, range)

  return (
    <div style={{ display: "grid", gap: 22 }}>
      <PageHeading
        title="资源监控"
        description="全维度采集宿主机 CPU、内存、磁盘 I/O、网络、核心服务进程与业务延迟（1 分钟采集，24h 原始精度 / 7d 峰值聚合）。"
        action={headerActions}
      />

      {/* 宿主机概况与健康状态条 */}
      <section
        className="data-panel"
        style={{
          padding: "14px 20px",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 14,
        }}
      >
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 14,
            fontSize: 12,
          }}
        >
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontWeight: 600,
              fontSize: 13,
            }}
          >
            <Server size={15} />
            {host?.hostname ?? "未知主机"}
          </span>
          {levelBadge(latest.level)}
          {host && (
            <>
              <span className="muted">内核 {host.kernel}</span>
              <span className="muted">{host.cpuCores} vCPU</span>
              <span className="muted">
                内存 {formatBytes(host.memTotalBytes)}
              </span>
              <span className="muted">
                磁盘 {formatBytes(host.diskTotalBytes)} ({host.diskPath})
              </span>
              <span className="muted">
                运行时间 {formatUptime(host.uptimeSeconds)}
              </span>
            </>
          )}
        </div>
        <div
          className="muted mono"
          style={{ display: "flex", flexWrap: "wrap", gap: 14, fontSize: 11 }}
        >
          <span>最近采集：{dateTime(data.updatedAt)}</span>
          <span>当前窗口：{points.length} 个采样点</span>
        </div>
      </section>

      {/* 当前活动告警条 */}
      {latest.alerts.length > 0 && (
        <section
          className="data-panel"
          style={{
            borderColor: "var(--destructive)",
            padding: "14px 18px",
            display: "grid",
            gap: 8,
          }}
          role="alert"
        >
          <strong style={{ fontSize: 13, color: "var(--destructive)" }}>
            当前存在 {latest.alerts.length} 条活动告警
          </strong>
          {latest.alerts.map((alert, idx) => (
            <div
              key={`${alert.code}-${idx}`}
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
              }}
            >
              <Badge tone={alert.level === "crit" ? "danger" : "accent"}>
                {alert.level.toUpperCase()}
              </Badge>
              <code className="mono">{alert.code}</code>
              <span>{alert.message}</span>
            </div>
          ))}
        </section>
      )}

      {/* 顶部 6 项核心 KPI */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: 14,
        }}
      >
        <KpiCard
          icon={<Cpu size={16} />}
          label="CPU 总占比"
          value={`${p.cpuTotal.toFixed(1)}%`}
          sub={`负载 ${p.load1.toFixed(2)} / ${p.load5.toFixed(2)} / ${p.load15.toFixed(2)} · I/O Wait ${p.cpuIowait.toFixed(1)}%`}
          tone={cpuTone}
        />
        <KpiCard
          icon={<MemoryStick size={16} />}
          label="宿主机内存"
          value={`${p.memUsedPercent.toFixed(1)}%`}
          sub={`已用 ${formatBytes(p.memUsedBytes)} · 缓存 ${formatBytes(p.memCachedBytes)} · Swap ${formatBytes(p.swapUsedBytes)}`}
          tone={memTone}
        />
        <KpiCard
          icon={<HardDrive size={16} />}
          label="磁盘与 Inode"
          value={`${latest.storage.diskUsedPercent.toFixed(1)}%`}
          sub={`已用 ${formatBytes(latest.storage.diskUsedBytes)} / 剩余 ${formatBytes(latest.storage.diskFreeBytes)} · Inode ${latest.storage.inodeUsedPercent.toFixed(1)}%`}
          tone={diskTone}
        />
        <KpiCard
          icon={<Network size={16} />}
          label="网络实时速率"
          value={`↓ ${formatRate(p.netRxBps)}`}
          sub={`↑ ${formatRate(p.netTxBps)} · TCP 已连 ${p.tcpEstablished} / TW ${p.tcpTimeWait}`}
          tone="positive"
        />
        <KpiCard
          icon={<Activity size={16} />}
          label="CRDT SSE 与写延迟"
          value={`${p.sseActive} / ${p.sseMaxGlobal || 3500}`}
          sub={`占比 ${(p.sseRatio * 100).toFixed(1)}% · SQLite P95 ${p.dbWriteP95Ms.toFixed(1)} ms / Max ${p.dbWriteMaxMs.toFixed(1)} ms`}
          tone={sseTone}
        />
        <KpiCard
          icon={<Database size={16} />}
          label="HTTP 流量（近 5 分钟）"
          value={`${latest.caddyWindow5m.total.toLocaleString("zh-CN")} req`}
          sub={`近 1m ${p.http1mTotal} · 429: ${latest.caddyWindow5m.status429} · 5xx: ${latest.caddyWindow5m.status5xx} · 库体积 ${formatBytes(p.libraryDbBytes + p.accountDbBytes)}`}
          tone={httpTone}
        />
      </div>

      {/* 12 组全维度 Recharts 交互图表（桌面端双列，窄屏单列） */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(460px, 100%), 1fr))",
          gap: 16,
        }}
      >
        {/* 1. CPU 明细堆叠面积图 */}
        <ChartCard
          title="CPU 使用率明细"
          subtitle={`当前 ${p.cpuTotal.toFixed(1)}%`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis
                domain={[0, 100]}
                tick={AXIS_TICK}
                tickFormatter={(v: number) => `${v}%`}
                width={44}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => `${v.toFixed(2)}%`}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Area
                type="monotone"
                dataKey="cpuUser"
                name="用户态 (user)"
                stackId="cpu"
                stroke={CHART_COLORS.emerald}
                fill={CHART_COLORS.emerald}
                fillOpacity={0.35}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="cpuSystem"
                name="内核态 (sys)"
                stackId="cpu"
                stroke={CHART_COLORS.blue}
                fill={CHART_COLORS.blue}
                fillOpacity={0.35}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="cpuIowait"
                name="I/O 等待"
                stackId="cpu"
                stroke={CHART_COLORS.amber}
                fill={CHART_COLORS.amber}
                fillOpacity={0.45}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="cpuSteal"
                name="宿主机抢占 (steal)"
                stackId="cpu"
                stroke={CHART_COLORS.rose}
                fill={CHART_COLORS.rose}
                fillOpacity={0.45}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 2. 系统负载 Load Average */}
        <ChartCard
          title="系统负载（Load Average）"
          subtitle={host ? `${host.cpuCores} 核警戒基线` : undefined}
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis tick={AXIS_TICK} width={44} />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => v.toFixed(2)}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              {host && host.cpuCores > 0 && (
                <ReferenceLine
                  y={host.cpuCores}
                  stroke={CHART_COLORS.rose}
                  strokeDasharray="4 4"
                />
              )}
              <Line
                type="monotone"
                dataKey="load1"
                name="1 分钟"
                stroke={CHART_COLORS.emerald}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="load5"
                name="5 分钟"
                stroke={CHART_COLORS.blue}
                dot={false}
                strokeWidth={1.75}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="load15"
                name="15 分钟"
                stroke={CHART_COLORS.violet}
                dot={false}
                strokeWidth={1.5}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 3. 宿主机内存与缓存 */}
        <ChartCard
          title="宿主机内存、缓存与 Swap"
          subtitle={`总内存 ${formatBytes(host?.memTotalBytes)}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis
                tick={AXIS_TICK}
                tickFormatter={(v: number) => formatBytes(v, 0)}
                width={66}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => formatBytes(v, 2)}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Area
                type="monotone"
                dataKey="memUsedBytes"
                name="已用内存"
                stroke={CHART_COLORS.blue}
                fill={CHART_COLORS.blue}
                fillOpacity={0.22}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="memCachedBytes"
                name="页缓存 (Cache/Buf)"
                stroke={CHART_COLORS.teal}
                fill={CHART_COLORS.teal}
                fillOpacity={0.18}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="swapUsedBytes"
                name="Swap 已用"
                stroke={CHART_COLORS.rose}
                fill={CHART_COLORS.rose}
                fillOpacity={0.2}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 4. 核心服务内存对比 (RSS) */}
        <ChartCard
          title="核心服务内存占用对比（RSS）"
          subtitle={`合计 ${formatBytes(p.apiRssBytes + p.crdtRssBytes + p.caddyRssBytes)}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis
                tick={AXIS_TICK}
                tickFormatter={(v: number) => formatBytes(v, 0)}
                width={66}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => formatBytes(v, 2)}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Line
                type="monotone"
                dataKey="apiRssBytes"
                name="API (folinel)"
                stroke={CHART_COLORS.emerald}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="crdtRssBytes"
                name="CRDT (crdt_sync)"
                stroke={CHART_COLORS.blue}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="caddyRssBytes"
                name="Caddy"
                stroke={CHART_COLORS.amber}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 5. 核心服务 CPU 占用对比 */}
        <ChartCard
          title="核心服务进程 CPU 对比（%）"
          subtitle="单核 100% 基准"
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis
                tick={AXIS_TICK}
                tickFormatter={(v: number) => `${v}%`}
                width={48}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => `${v.toFixed(2)}%`}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Line
                type="monotone"
                dataKey="apiCpuPercent"
                name="API CPU"
                stroke={CHART_COLORS.emerald}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="crdtCpuPercent"
                name="CRDT CPU"
                stroke={CHART_COLORS.blue}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="caddyCpuPercent"
                name="Caddy CPU"
                stroke={CHART_COLORS.amber}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 6. 核心服务文件句柄 (FD) */}
        <ChartCard
          title="核心服务打开句柄数（FD）"
          subtitle={`系统总 FD ${p.sysFdAllocated.toLocaleString("zh-CN")} / ${p.sysFdMax.toLocaleString("zh-CN")}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis tick={AXIS_TICK} width={48} />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => `${Math.round(v)} FD`}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Line
                type="monotone"
                dataKey="apiFdCount"
                name="API FD"
                stroke={CHART_COLORS.emerald}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="crdtFdCount"
                name="CRDT FD"
                stroke={CHART_COLORS.blue}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="caddyFdCount"
                name="Caddy FD"
                stroke={CHART_COLORS.amber}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 7. 网络吞吐速率 (Rx / Tx) */}
        <ChartCard
          title="公网网卡吞吐速率（Rx / Tx）"
          subtitle={`↓ ${formatRate(p.netRxBps)} · ↑ ${formatRate(p.netTxBps)}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis
                tick={AXIS_TICK}
                tickFormatter={(v: number) => formatRate(v)}
                width={74}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => formatRate(v)}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Area
                type="monotone"
                dataKey="netRxBps"
                name="入站 (Rx)"
                stroke={CHART_COLORS.cyan}
                fill={CHART_COLORS.cyan}
                fillOpacity={0.22}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="netTxBps"
                name="出站 (Tx)"
                stroke={CHART_COLORS.indigo}
                fill={CHART_COLORS.indigo}
                fillOpacity={0.22}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 8. TCP 连接状态分布 */}
        <ChartCard
          title="TCP 连接状态分布"
          subtitle={`ESTABLISHED ${p.tcpEstablished} · CLOSE_WAIT ${p.tcpCloseWait}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis tick={AXIS_TICK} width={48} />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => `${Math.round(v)} 条`}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Line
                type="monotone"
                dataKey="tcpEstablished"
                name="ESTABLISHED"
                stroke={CHART_COLORS.emerald}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="tcpTimeWait"
                name="TIME_WAIT"
                stroke={CHART_COLORS.amber}
                dot={false}
                strokeWidth={1.75}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="tcpCloseWait"
                name="CLOSE_WAIT"
                stroke={CHART_COLORS.rose}
                dot={false}
                strokeWidth={1.75}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="tcpListen"
                name="LISTEN"
                stroke={CHART_COLORS.slate}
                dot={false}
                strokeWidth={1.5}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 9. 磁盘 I/O 吞吐与 IOPS */}
        <ChartCard
          title="磁盘 I/O 吞吐与 IOPS"
          subtitle={`读 ${formatRate(p.diskReadBps)} · 写 ${formatRate(p.diskWriteBps)}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis
                yAxisId="bps"
                tick={AXIS_TICK}
                tickFormatter={(v: number) => formatRate(v)}
                width={74}
              />
              <YAxis
                yAxisId="iops"
                orientation="right"
                tick={AXIS_TICK}
                width={42}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v, key) =>
                      key.includes("Iops")
                        ? `${v.toFixed(1)} IOPS`
                        : formatRate(v)
                    }
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Area
                yAxisId="bps"
                type="monotone"
                dataKey="diskReadBps"
                name="读吞吐"
                stroke={CHART_COLORS.cyan}
                fill={CHART_COLORS.cyan}
                fillOpacity={0.18}
                isAnimationActive={false}
              />
              <Area
                yAxisId="bps"
                type="monotone"
                dataKey="diskWriteBps"
                name="写吞吐"
                stroke={CHART_COLORS.orange}
                fill={CHART_COLORS.orange}
                fillOpacity={0.2}
                isAnimationActive={false}
              />
              <Line
                yAxisId="iops"
                type="monotone"
                dataKey="diskReadIops"
                name="读 IOPS"
                stroke={CHART_COLORS.blue}
                dot={false}
                strokeWidth={1.5}
                strokeDasharray="3 3"
                isAnimationActive={false}
              />
              <Line
                yAxisId="iops"
                type="monotone"
                dataKey="diskWriteIops"
                name="写 IOPS"
                stroke={CHART_COLORS.rose}
                dot={false}
                strokeWidth={1.5}
                strokeDasharray="3 3"
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 10. SQLite 数据库与 WAL 体积 */}
        <ChartCard
          title="SQLite 主库与 WAL 体积"
          subtitle={`内容库 ${formatBytes(p.libraryDbBytes)} · 账号库 ${formatBytes(p.accountDbBytes)}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis
                tick={AXIS_TICK}
                tickFormatter={(v: number) => formatBytes(v, 1)}
                width={70}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => formatBytes(v, 2)}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Line
                type="monotone"
                dataKey="libraryDbBytes"
                name="内容库 (library.sqlite)"
                stroke={CHART_COLORS.emerald}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="accountDbBytes"
                name="账号库 (folinel.sqlite)"
                stroke={CHART_COLORS.blue}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="libraryWalBytes"
                name="内容库 WAL"
                stroke={CHART_COLORS.amber}
                dot={false}
                strokeWidth={1.5}
                strokeDasharray="3 3"
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="accountWalBytes"
                name="账号库 WAL"
                stroke={CHART_COLORS.violet}
                dot={false}
                strokeWidth={1.5}
                strokeDasharray="3 3"
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 11. Caddy HTTP 流量与错误（每分钟） */}
        <ChartCard
          title="Caddy HTTP 吞吐与异常（每分钟）"
          subtitle={`最近 1m：${p.http1mTotal} 次 · 429: ${p.http1m429} · 5xx: ${p.http1m5xx}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis yAxisId="req" tick={AXIS_TICK} width={48} />
              <YAxis
                yAxisId="err"
                orientation="right"
                tick={AXIS_TICK}
                width={38}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v) => `${Math.round(v)} 次`}
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Bar
                yAxisId="req"
                dataKey="http1mTotal"
                name="总请求数"
                fill={CHART_COLORS.emerald}
                fillOpacity={0.35}
                isAnimationActive={false}
              />
              <Line
                yAxisId="err"
                type="monotone"
                dataKey="http1m429"
                name="429 限流"
                stroke={CHART_COLORS.amber}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                yAxisId="err"
                type="monotone"
                dataKey="http1m5xx"
                name="5xx 异常"
                stroke={CHART_COLORS.rose}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                yAxisId="err"
                type="monotone"
                dataKey="http1m502"
                name="502 网关"
                stroke={CHART_COLORS.violet}
                dot={false}
                strokeWidth={1.5}
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </ChartCard>

        {/* 12. CRDT SSE 连接数与 SQLite 写延迟 */}
        <ChartCard
          title="CRDT SSE 连接与 SQLite 写延迟"
          subtitle={`慢写 ${p.dbWriteSlowCount} / 总写 ${p.dbWriteCount}`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={points}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="ts"
                tickFormatter={tickFormatter}
                tick={AXIS_TICK}
                minTickGap={32}
              />
              <YAxis
                yAxisId="ms"
                tick={AXIS_TICK}
                tickFormatter={(v: number) => `${v}ms`}
                width={52}
              />
              <YAxis
                yAxisId="sse"
                orientation="right"
                tick={AXIS_TICK}
                width={42}
              />
              <Tooltip
                content={(props) => (
                  <MetricTooltip
                    active={props.active}
                    payload={props.payload as ReadonlyArray<TooltipPayloadItem>}
                    label={props.label}
                    formatter={(v, key) =>
                      key === "sseActive"
                        ? `${Math.round(v)} 条`
                        : `${v.toFixed(2)} ms`
                    }
                  />
                )}
              />
              <Legend wrapperStyle={LEGEND_STYLE} />
              <Area
                yAxisId="sse"
                type="monotone"
                dataKey="sseActive"
                name="活动 SSE 连接"
                stroke={CHART_COLORS.cyan}
                fill={CHART_COLORS.cyan}
                fillOpacity={0.18}
                isAnimationActive={false}
              />
              <Line
                yAxisId="ms"
                type="monotone"
                dataKey="dbWriteP95Ms"
                name="SQLite 写 P95 (ms)"
                stroke={CHART_COLORS.blue}
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
              <Line
                yAxisId="ms"
                type="monotone"
                dataKey="dbWriteMaxMs"
                name="SQLite 写峰值 (ms)"
                stroke={CHART_COLORS.rose}
                dot={false}
                strokeWidth={1.75}
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </ChartCard>
      </div>

      {/* 核心 systemd 服务进程实时明细表 */}
      <section className="data-panel">
        <div className="panel-heading">
          <div>
            <h2>核心服务进程状态</h2>
          </div>
          <span>实时 systemd 与 /proc 采样</span>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>服务单元</th>
                <th>运行状态</th>
                <th>PID</th>
                <th>CPU 占比</th>
                <th>内存 RSS</th>
                <th>线程数</th>
                <th style={{ textAlign: "right" }}>打开句柄 (FD)</th>
              </tr>
            </thead>
            <tbody>
              {servicesList.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted" style={{ textAlign: "center" }}>
                    暂无服务进程数据
                  </td>
                </tr>
              ) : (
                servicesList.map(([unit, info]) => (
                  <tr key={unit}>
                    <td>
                      <div style={{ fontWeight: 500 }}>
                        {SERVICE_LABELS[unit] ?? unit}
                      </div>
                      <div className="mono muted" style={{ fontSize: 11 }}>
                        {unit}
                      </div>
                    </td>
                    <td>
                      <Badge
                        tone={
                          info.activeState === "active" ? "positive" : "danger"
                        }
                      >
                        {info.activeState}
                      </Badge>
                    </td>
                    <td className="mono">
                      {info.mainPid > 0 ? info.mainPid : "—"}
                    </td>
                    <td className="mono">{info.cpuPercent.toFixed(2)}%</td>
                    <td className="mono">{formatBytes(info.rssBytes, 1)}</td>
                    <td className="mono">{info.threads ?? "—"}</td>
                    <td className="mono">{info.fdCount ?? "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
