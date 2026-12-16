import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Activity, AlertTriangle, Radio, Shield, Wifi } from "lucide-react"
import { useState } from "react"
import { api } from "@/lib/api"
import { Button } from "./ui/button"
type Options = { page: boolean; enabled: boolean; sse: boolean }
type Settings = Options & {
  activeStreams: number
  maxStreams: number
  activeUntil: string | null
}
const key = ["diagnostics-settings"]
export function DiagnosticsPage() {
  const client = useQueryClient()
  const [duration, setDuration] = useState(60)
  const [draft, setDraft] = useState<Options>()
  const result = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api<Settings>("/diagnostics/settings", { signal }),
    refetchInterval: 5000,
  })
  const save = useMutation({
    mutationFn: (options: Options) =>
      api<Settings>("/diagnostics/settings", {
        method: "PUT",
        body: {
          page: options.page,
          enabled: options.enabled,
          sse: options.sse,
          durationMinutes: duration,
        },
      }),
    onSuccess: async (data) => {
      await client.cancelQueries({ queryKey: key })
      client.setQueryData(key, data)
      setDraft(undefined)
    },
  })
  const data = result.data
  if (!data)
    return (
      <p role="status">
        {result.error ? "无法读取配置，请稍后重试。" : "正在加载…"}
      </p>
    )
  const form = draft ?? data
  const active = data.enabled
  return (
    <section className="diag-admin-page">
      <div className="page-heading">
        <div>
          <h1>网络诊断</h1>
          <p>管理官网 /status 页面和公开测试接口。</p>
        </div>
        <span className={`diag-admin-status ${active ? "is-on" : ""}`}>
          <i />
          {active ? "测试已开放" : data.page ? "仅显示服务状态" : "页面已关闭"}
        </span>
      </div>
      <div className="diag-admin-metrics">
        <Metric
          icon={<Radio />}
          label="活动 SSE 连接"
          value={`${data.activeStreams} / ${data.maxStreams}`}
        />
        <Metric
          icon={<Shield />}
          label="通知测试"
          value={data.sse ? "已开放" : "已关闭"}
        />
        <Metric
          icon={<Activity />}
          label="自动关闭时间"
          value={
            data.activeUntil
              ? new Date(data.activeUntil).toLocaleString("zh-CN")
              : "—"
          }
        />
      </div>
      <fieldset className="diag-admin-card" disabled={save.isPending}>
        <div className="diag-admin-cardhead">
          <span className="diag-admin-icon">
            <Wifi size={19} />
          </span>
          <h2>公开访问设置</h2>
        </div>
        <div className="diag-admin-rule" />
        <div className="grid gap-5 text-sm">
          <label>
            <input
              type="checkbox"
              checked={form.page}
              onChange={(e) =>
                setDraft({ page: e.target.checked, enabled: false, sse: false })
              }
            />{" "}
            显示官网状态页和导航入口
          </label>
          <label>
            <input
              type="checkbox"
              disabled={!form.page}
              checked={form.enabled}
              onChange={(e) =>
                setDraft({ ...form, enabled: e.target.checked, sse: false })
              }
            />{" "}
            开放 HTTP 测速、上传和下载
          </label>
          <label>
            <input
              type="checkbox"
              disabled={!form.enabled}
              checked={form.sse}
              onChange={(e) => setDraft({ ...form, sse: e.target.checked })}
            />{" "}
            开放 SSE 心跳与测试通知
          </label>
          <div className="diag-duration">
            <label htmlFor="diag-duration">测试窗口</label>
            <select
              id="diag-duration"
              disabled={!form.enabled}
              value={duration}
              onChange={(e) => setDuration(Number(e.target.value))}
            >
              {[30, 60, 120, 240].map((n) => (
                <option key={n} value={n}>
                  {n} 分钟
                </option>
              ))}
            </select>
            <span>保存后重新计时，到期仅关闭主动测试。</span>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => save.mutate(form)}>保存设置</Button>
            <Button
              variant="destructive"
              disabled={!active}
              onClick={() =>
                save.mutate({ page: data.page, enabled: false, sse: false })
              }
            >
              立即停止所有测试
            </Button>
          </div>
        </div>
      </fieldset>
      {(save.isError || result.isError) && (
        <p role="alert">更新失败，请刷新核对当前状态。</p>
      )}
      {save.isSuccess && !draft && <p role="status">设置已保存</p>}
      <div className="diag-admin-note">
        <AlertTriangle size={16} />
        公开测试会消耗带宽。API 重启后恢复为仅显示基础状态，所有主动测试关闭。
      </div>
    </section>
  )
}
function Metric({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode
  label: string
  value: string
}) {
  return (
    <article className="diag-admin-metric">
      <span>{icon}</span>
      <small>{label}</small>
      <b>{value}</b>
    </article>
  )
}
