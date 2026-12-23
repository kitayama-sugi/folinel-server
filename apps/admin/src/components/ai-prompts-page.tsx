import { useQuery, useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { useState } from "react"
import { ApiError, api } from "@/lib/api"
import { Badge, Field, PageHeading, QueryState } from "./admin-ui"
import { Button } from "./ui/button"

const tasks = [
  ["translation", "翻译"],
  ["summary", "摘要"],
  ["article_qa", "文章问答"],
  ["article_summary", "文章总结"],
  ["library_qa", "资料库问答"],
  ["library_summary", "资料库总结"],
  ["custom_question", "自定义提问"],
] as const

type Task = (typeof tasks)[number][0]
type Templates = Record<Task, string>
type PromptSet = {
  revision: number
  templates: { task: Task; template: string | null }[]
}
const queryKey = ["ai-prompts"]
const endpoint = "/ai-prompts"
const readTemplates = (value: PromptSet) =>
  Object.fromEntries(
    tasks.map(([task]) => [
      task,
      value.templates.find((row) => row.task === task)?.template ?? "",
    ])
  ) as Templates

export function AiPromptsPage() {
  const client = useQueryClient()
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api<PromptSet>(endpoint, { signal }),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const [draft, setDraft] = useState<{ revision: number; values: Templates }>()
  const [busy, setBusy] = useState(false)
  const [mustReload, setMustReload] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const data = query.data
  const saved = data && readTemplates(data)
  const values = draft?.values ?? saved
  const revision = draft?.revision ?? data?.revision
  const dirty = !!(
    draft &&
    data &&
    (draft.revision !== data.revision ||
      tasks.some(([task]) => draft.values[task] !== saved?.[task]))
  )
  const pending = busy || query.isFetching

  async function reload(conflict = false) {
    setError("")
    setNotice("")
    const latest = await query.refetch()
    if (latest.isError) {
      setError(
        conflict
          ? "修订冲突，无法读取最新版本。本地草稿仍保留，重新读取后才能发布。"
          : latest.error.message
      )
      return
    }
    setDraft(undefined)
    setMustReload(false)
    setNotice(
      conflict
        ? "修订冲突：已载入服务器最新版本，未发布的草稿已丢弃。"
        : "已重新读取最新版本。"
    )
  }

  async function publish() {
    if (!draft || !dirty || pending || mustReload) return
    if (tasks.some(([task]) => !draft.values[task].trim())) {
      setError("七项模板均须填写非空内容。")
      return
    }
    setBusy(true)
    setError("")
    setNotice("")
    try {
      const result = await api<PromptSet>(endpoint, {
        method: "PUT",
        body: {
          revision: draft.revision,
          templates: tasks.map(([task]) => ({
            task,
            template: draft.values[task],
          })),
        },
      })
      client.setQueryData(queryKey, result)
      void client.invalidateQueries({ queryKey: ["audit"] })
      setDraft(undefined)
      setNotice(`已发布修订 ${result.revision}。`)
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setMustReload(true)
        await reload(true)
      } else {
        if (cause instanceof ApiError && cause.status === 0) setMustReload(true)
        setError(cause instanceof Error ? cause.message : "发布失败，请重试。")
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PageHeading
        title="AI 任务提示词"
        description="发布时整体替换七项固定任务模板。审计记录修订号与任务数量，不记录模板正文。"
        action={revision !== undefined && <Badge>当前修订 {revision}</Badge>}
      />
      {!values || revision === undefined ? (
        <QueryState
          pending={query.isPending || query.isFetching}
          error={query.error}
          retry={() => reload()}
        />
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">
              尚未配置的模板显示为空白。重新读取将丢弃未发布修改。
            </p>
            <Button
              variant="outline"
              disabled={pending}
              onClick={() => void reload()}
            >
              <RefreshCw size={16} />
              重新读取
            </Button>
          </div>
          <fieldset disabled={pending} className="grid min-w-0 gap-4">
            {tasks.map(([task, label]) => (
              <div className="data-panel min-w-0 p-5" key={task}>
                <Field label={`${label} · ${task}`}>
                  <textarea
                    name={task}
                    rows={5}
                    maxLength={20000}
                    value={values[task]}
                    onChange={(event) => {
                      setDraft({
                        revision,
                        values: { ...values, [task]: event.target.value },
                      })
                      setNotice("")
                      if (!mustReload) setError("")
                    }}
                    className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm"
                  />
                </Field>
              </div>
            ))}
          </fieldset>
          <div className="sticky bottom-0 z-10 mt-4 flex flex-wrap items-center gap-3 border-t bg-background py-4">
            {error ? (
              <p role="alert" className="error-message mr-auto">
                {error}
              </p>
            ) : (
              <span
                role="status"
                className="mr-auto text-xs text-muted-foreground"
              >
                {notice || (dirty ? "有未发布的修改" : "已加载当前配置")}
              </span>
            )}
            <Button
              variant="outline"
              disabled={!dirty || pending || mustReload}
              onClick={() => {
                setDraft(undefined)
                setError("")
                setNotice("")
              }}
            >
              撤销修改
            </Button>
            <Button
              disabled={!dirty || pending || mustReload}
              onClick={() => void publish()}
            >
              {busy ? "正在发布…" : "发布提示词"}
            </Button>
          </div>
        </>
      )}
    </>
  )
}
