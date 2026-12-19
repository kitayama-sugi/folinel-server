import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Plus, Trash2, RefreshCw, ArrowDown, ArrowUp } from "lucide-react"
import { useState, type FormEvent } from "react"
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

const endpoint = "/vector-providers"
const queryKey = ["vector-providers"]
type Row = VectorConfig["providers"][number]

export function VectorSettingsPage() {
  const client = useQueryClient()
  const [edited, setEdited] = useState<Row[]>()
  const [reset, setReset] = useState(0)
  const [draft, setDraft] = useState<VectorDraft>()
  const [notice, setNotice] = useState("")
  const [testing, setTesting] = useState("")
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api<VectorConfig>(endpoint, { signal }),
    enabled: !edited,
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
  const rows = edited ?? data.providers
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
        model: field("model"),
        timeoutMs: Number(field("timeout")),
        apiKey: field("key") || undefined,
        enabled: field("enabled") === "on",
        priority: i + 1,
      }
    })
    if (new Set(providers.map((p) => p.baseUrl)).size !== providers.length) {
      setNotice("各站点的接口地址不能重复。")
      return
    }
    setDraft({ revision, inputRate: Number(form.get("rate")), providers })
  }
  async function check(row: Row) {
    setTesting(row.id)
    setNotice("")
    try {
      const result = await api<{ latencyMs: number; dimensions: number }>(
        `${endpoint}/${row.id}/test`,
        { method: "POST", timeoutMs: 35000 }
      )
      setNotice(
        `${row.name} 测试通过，${result.latencyMs} ms · ${result.dimensions} 维`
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
        title="向量服务"
        description="Qwen3-Embedding-8B · 1024 维。Pro+ 会员生成向量、建立索引和搜索时按输入字数扣点。"
        action={<Badge>修订 {revision}</Badge>}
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
              <h2>用量与切换规则</h2>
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
                    model: "Qwen3-Embedding-8B",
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
              尚未配置站点。添加兼容 OpenAI Embeddings 的站点后即可启用。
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
                    {cooling && (
                      <Badge tone="danger">
                        暂停至 {dateTime(row.cooldownUntil)}
                      </Badge>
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
                  <Field label="接口地址（自动追加 /embeddings）">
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
                      required
                      maxLength={128}
                      name={`${row.id}-model`}
                      defaultValue={row.model}
                    />
                  </Field>
                  <Field label="超时（毫秒）">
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
            title: "保存向量服务配置",
            description: `每千字符 ${draft.inputRate} 点。${
              draft.providers.some((p) => p.enabled)
                ? `用户文本可能依次发送至：${draft.providers
                    .filter((p) => p.enabled)
                    .map((p) => p.baseUrl)
                    .join("、")}。`
                : "没有启用的站点，向量服务将暂停。"
            }未列出的原站点会被删除。`,
            label: "确认保存",
            run: async () => {
              const saved = await api<VectorConfig>(endpoint, {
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
            setNotice("向量配置已保存")
          }}
        />
      )}
    </>
  )
}
