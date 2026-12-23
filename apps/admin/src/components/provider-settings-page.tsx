import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Plus, Trash2, RefreshCw, ArrowDown, ArrowUp } from "lucide-react"
import { useState, type FormEvent } from "react"
import type {
  ProviderConfig,
  ProviderDraft,
} from "../../../api/src/routes/ai-providers/model"
import type {
  VectorConfig,
  VectorDraft,
} from "../../../api/src/routes/vectors/model"
import { api, dateTime } from "@/lib/api"
import {
  Badge,
  ConfirmAction,
  Field,
  PageHeading,
  QueryState,
} from "./admin-ui"
import { Button } from "./ui/button"

type Row = VectorConfig["providers"][number] & { paused?: boolean }

export function ProviderSettingsPage({ ai }: { ai: boolean }) {
  const endpoint = ai ? "/ai-providers" : "/vector-providers"
  const queryKey = [endpoint]
  const client = useQueryClient()
  const [edited, setEdited] = useState<Row[]>()
  const [reset, setReset] = useState(0)
  const [draft, setDraft] = useState<VectorDraft | ProviderDraft>()
  const [model, setModel] = useState<string>()
  const [notice, setNotice] = useState("")
  const [testing, setTesting] = useState("")
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api<VectorConfig | ProviderConfig>(endpoint, { signal }),
    enabled: !edited && !testing,
    staleTime: 0,
    refetchInterval: 30000,
  })
  const data = query.data
  if (!data)
    return (
      <QueryState
        pending={query.isPending}
        error={query.error}
        retry={query.refetch}
      />
    )
  const rows: Row[] = edited ?? data.providers
  const settings = "model" in data ? data : undefined
  const selectedModel = model ?? settings?.model ?? ""
  const revision = data.revision
  function edit(next: Row[]) {
    setEdited(next)
    setNotice("")
  }
  function move(i: number, step: number) {
    const next = [...rows]
    const [row] = next.splice(i, 1)
    next.splice(i + step, 0, row)
    edit(next)
  }
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const providers = rows.map((row, i) => {
      const field = (key: string) =>
        String(form.get(`${row.id}-${key}`) ?? "").trim()
      return {
        id: row.id,
        name: field("name"),
        baseUrl: field("url"),
        model: field("model") || selectedModel.trim(),
        timeoutMs: Number(field("timeout")),
        apiKey: field("key") || undefined,
        enabled: field("enabled") === "on",
        priority: i + 1,
      }
    })
    if (
      new Set(providers.map((p) => new URL(p.baseUrl).href.replace(/\/+$/, "")))
        .size !== providers.length
    ) {
      setNotice("各站点的接口地址不能重复。")
      return
    }
    if (ai) {
      const enabled = form.has("active")
      if (enabled && !providers.some((p) => p.enabled))
        return setNotice("开启服务前请至少启用一个站点。")
      if (
        providers.some(
          (p) =>
            p.model.split("/").at(-1)?.toLowerCase() !==
            selectedModel.trim().toLowerCase()
        )
      )
        return setNotice("站点模型必须与统一模型一致，可添加命名空间前缀。")
      setDraft({
        revision,
        enabled,
        model: selectedModel.trim(),
        providers,
        inputRate: Number(form.get("rate")) || null,
        outputRate: Number(form.get("outputRate")) || null,
        maxInput: Number(form.get("maxInput")),
        maxOutput: Number(form.get("maxOutput")),
        concurrency: Number(form.get("concurrency")),
      })
    } else
      setDraft({ revision, inputRate: Number(form.get("rate")), providers })
  }
  async function check(row: Row) {
    setTesting(row.id)
    setNotice("")
    try {
      const result = await api<{
        latencyMs: number
        dimensions?: number
        firstTextMs?: number
      }>(`${endpoint}/${row.id}/test`, {
        method: "POST",
        timeoutMs: ai ? 50000 : 35000,
      })
      setNotice(
        ai
          ? `${row.name} 测试通过，首字 ${result.firstTextMs} ms · 总耗时 ${result.latencyMs} ms`
          : `${row.name} 测试通过，${result.latencyMs} ms · ${result.dimensions} 维`
      )
      await query.refetch()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "测试失败。")
    } finally {
      setTesting("")
    }
  }
  return (
    <>
      <PageHeading
        title={ai ? "AI 生成服务" : "向量服务"}
        description={
          ai
            ? "Pro+ 会员使用统一模型进行流式问答，与向量服务共用每月点数。"
            : "Qwen3-Embedding-8B · 1024 维。Pro+ 会员生成向量、建立索引和搜索时按输入字数扣点。"
        }
        action={
          <Badge tone={settings?.enabled ? "positive" : "neutral"}>
            {settings ? `${settings.enabled ? "已开启" : "已关闭"} · ` : ""}修订{" "}
            {revision}
          </Badge>
        }
      />
      <form
        autoComplete="off"
        onSubmit={review}
        onChange={() => {
          if (!edited) edit(rows)
        }}
      >
        <fieldset
          key={`${revision}:${reset}`}
          className="min-w-0"
          disabled={!!draft || !!testing || query.isFetching}
        >
          <section className="data-panel mb-5">
            <div className="panel-heading flex-wrap">
              <h2>{ai ? "模型与用量" : "用量与切换规则"}</h2>
              <Button
                type="button"
                variant="outline"
                disabled={!!edited}
                onClick={() => void query.refetch()}
              >
                <RefreshCw />
                刷新状态
              </Button>
            </div>
            <div className="form-grid items-center p-5">
              {settings ? (
                <>
                  <Field label="统一模型">
                    <input
                      required
                      maxLength={128}
                      name="model"
                      value={selectedModel}
                      onChange={(event) => setModel(event.target.value)}
                      placeholder="填写不含命名空间的模型名"
                    />
                  </Field>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      name="active"
                      type="checkbox"
                      defaultChecked={settings.enabled}
                    />
                    开启官方 AI
                  </label>
                  <Field label="输入单价（点 / 千字）">
                    <input
                      type="number"
                      min={1}
                      max={1000000}
                      name="rate"
                      defaultValue={settings.inputRate ?? ""}
                      placeholder="沿用服务端环境变量"
                    />
                  </Field>
                  <Field label="输出单价（点 / 千字）">
                    <input
                      type="number"
                      min={1}
                      max={1000000}
                      name="outputRate"
                      defaultValue={settings.outputRate ?? ""}
                      placeholder="沿用服务端环境变量"
                    />
                  </Field>
                  <Field label="单次输入上限（字）">
                    <input
                      required
                      type="number"
                      min={1}
                      max={200000}
                      name="maxInput"
                      defaultValue={settings.maxInput}
                    />
                  </Field>
                  <Field label="单次输出上限（字）">
                    <input
                      required
                      type="number"
                      min={1}
                      max={32000}
                      name="maxOutput"
                      defaultValue={settings.maxOutput}
                    />
                  </Field>
                  <Field label="每个账号的并发上限">
                    <input
                      required
                      type="number"
                      min={1}
                      max={8}
                      name="concurrency"
                      defaultValue={settings.concurrency}
                    />
                  </Field>
                  <p className="text-xs leading-6 text-muted-foreground">
                    按非空白字符扣点，输入包含历史消息。首字前可按顺序切换站点，临时故障冷却
                    60 秒。输出后中断不再切换。
                  </p>
                </>
              ) : (
                <>
                  <Field label="每 1,000 个非空白字符扣除的点数">
                    <input
                      name="rate"
                      type="number"
                      required
                      min="1"
                      max="1000000"
                      defaultValue={data.inputRate ?? ""}
                      placeholder="请设置整数单价"
                    />
                  </Field>
                  <p className="text-xs leading-6 text-muted-foreground">
                    按列表顺序调用启用的站点。故障站点暂停 60
                    秒，同一请求切换站点只扣一次点。所有站点均不可用时不扣点。
                  </p>
                </>
              )}
            </div>
          </section>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-semibold">上游站点 · {rows.length} / 10</h2>
            <Button
              type="button"
              variant="outline"
              disabled={rows.length >= 10}
              onClick={() =>
                edit([
                  ...rows,
                  {
                    id: crypto.randomUUID(),
                    name: "",
                    baseUrl: "",
                    timeoutMs: 8000,
                    model: ai ? "" : "Qwen3-Embedding-8B",
                    enabled: true,
                    priority: rows.length + 1,
                    apiKeyConfigured: false,
                    cooldownUntil: null,
                  },
                ])
              }
            >
              <Plus />
              添加站点
            </Button>
          </div>
          {!rows.length && (
            <p className="data-panel p-6 text-center text-sm text-muted-foreground">
              尚未配置站点。添加兼容 OpenAI{" "}
              {ai ? "Chat Completions" : "Embeddings"} 的站点后即可启用。
            </p>
          )}
          {rows.map((row, i) => {
            const cooling =
              row.cooldownUntil &&
              Date.parse(row.cooldownUntil) > query.dataUpdatedAt
            const saved = data.providers.find((p) => p.id === row.id)
            return (
              <section className="data-panel mb-4" key={row.id}>
                <div className="panel-heading flex-wrap">
                  <div className="flex-wrap">
                    <h2>优先级 {i + 1}</h2>
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        name={`${row.id}-enabled`}
                        defaultChecked={row.enabled}
                      />
                      启用
                    </label>
                    {row.paused ? (
                      <Badge tone="danger">
                        已暂停 · 检查密钥或余额后测试恢复
                      </Badge>
                    ) : (
                      cooling && (
                        <Badge tone="danger">
                          暂停至 {dateTime(row.cooldownUntil)}
                        </Badge>
                      )
                    )}
                  </div>
                  <div className="flex-wrap">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!!edited || !saved}
                      onClick={() => void check(row)}
                    >
                      {testing === row.id ? "正在测试…" : "测试连接"}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`上移站点 ${i + 1}`}
                      disabled={!i}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`下移站点 ${i + 1}`}
                      disabled={i === rows.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`删除站点 ${i + 1}`}
                      onClick={() => edit(rows.filter((r) => r.id !== row.id))}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
                <div className="form-grid p-5">
                  <Field label="站点名称">
                    <input
                      required
                      maxLength={80}
                      name={`${row.id}-name`}
                      defaultValue={row.name}
                    />
                  </Field>
                  <Field
                    label={`接口地址（自动追加 ${ai ? "/chat/completions" : "/embeddings"}）`}
                  >
                    <input
                      required
                      type="url"
                      pattern="https://.*"
                      maxLength={512}
                      placeholder="https://api.example.com/v1"
                      name={`${row.id}-url`}
                      defaultValue={row.baseUrl}
                      onChange={(event) => {
                        const baseUrl = event.currentTarget.value
                        edit(
                          rows.map((r) =>
                            r.id === row.id ? { ...r, baseUrl } : r
                          )
                        )
                      }}
                    />
                  </Field>
                  <Field label="上游模型标识">
                    <input
                      required={!ai}
                      maxLength={ai ? 192 : 128}
                      placeholder={
                        ai ? selectedModel || "留空使用统一模型" : undefined
                      }
                      name={`${row.id}-model`}
                      defaultValue={
                        settings && row.model === settings.model
                          ? ""
                          : row.model
                      }
                    />
                  </Field>
                  <Field label={ai ? "首字时限（毫秒）" : "超时（毫秒）"}>
                    <input
                      required
                      type="number"
                      min={1000}
                      max={30000}
                      name={`${row.id}-timeout`}
                      defaultValue={row.timeoutMs}
                    />
                  </Field>
                  <Field label="API Key">
                    <input
                      type="password"
                      autoComplete="new-password"
                      required={!saved || saved.baseUrl !== row.baseUrl}
                      maxLength={4096}
                      name={`${row.id}-key`}
                      placeholder={
                        saved?.baseUrl === row.baseUrl
                          ? "已设置，留空保留"
                          : "请输入此站点的密钥"
                      }
                    />
                  </Field>
                  <p className="self-center text-xs leading-6 text-muted-foreground">
                    {ai && "模型标识可带供应商前缀，留空使用统一模型。"}
                    地址变更后需要重新填写密钥。保存后可用固定文本测试连接，测试可能产生上游费用。
                  </p>
                </div>
              </section>
            )
          })}
        </fieldset>
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-3 border-t bg-background py-4">
          <span role="status" className="mr-auto text-xs text-muted-foreground">
            {query.error
              ? "配置读取失败，请刷新。"
              : notice || (edited ? "有未保存的修改" : "已加载当前配置")}
          </span>
          <Button
            type="button"
            variant="outline"
            disabled={!edited}
            onClick={() => {
              setEdited(undefined)
              setModel(undefined)
              setNotice("")
              setReset(reset + 1)
            }}
          >
            撤销修改
          </Button>
          <Button
            type="submit"
            disabled={
              !edited ||
              !!draft ||
              !!testing ||
              query.isFetching ||
              !!query.error
            }
          >
            保存配置
          </Button>
        </div>
      </form>
      {draft && (
        <ConfirmAction
          action={{
            title: ai ? "保存 AI 生成服务配置" : "保存向量服务配置",
            description: `${"model" in draft ? `模型 ${draft.model}。每千字输入 ${draft.inputRate ?? "按环境配置"}、输出 ${draft.outputRate ?? "按环境配置"}（点）。` : `每千字符 ${draft.inputRate} 点。`}${
              draft.providers.some((p) => p.enabled) &&
              (!("enabled" in draft) || draft.enabled)
                ? `用户文本可能依次发送至：${draft.providers
                    .filter((p) => p.enabled)
                    .map((p) => p.baseUrl)
                    .join("、")}。`
                : ai
                  ? "官方 AI 将关闭。"
                  : "没有启用的站点，向量服务将暂停。"
            }未列出的原站点会被删除。`,
            label: "确认保存",
            run: async () => {
              const saved = await api<VectorConfig | ProviderConfig>(endpoint, {
                method: "PUT",
                body: draft,
              })
              client.setQueryData(queryKey, saved)
              void client.invalidateQueries({ queryKey: ["audit"] })
            },
          }}
          onClose={() => setDraft(undefined)}
          onSuccess={() => {
            setEdited(undefined)
            setModel(undefined)
            setNotice(ai ? "AI 生成配置已保存" : "向量配置已保存")
          }}
        />
      )}
    </>
  )
}
