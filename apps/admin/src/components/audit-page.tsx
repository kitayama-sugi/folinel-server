import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { ChevronLeft, ChevronRight, ScrollText, RefreshCw } from "lucide-react"
import { api, dateTime, formFilters, queryString } from "@/lib/api"
import type { AuditPage as AuditResult } from "@/lib/models"
import { Button } from "./ui/button"
import { Badge, Field, PageHeading, QueryState } from "./admin-ui"
export function AuditPage() {
  const [filters, setFilters] = useState<Record<string, string>>({})
  const [cursors, setCursors] = useState<string[]>([])
  const audit = useQuery({
    queryKey: ["audit", filters, cursors.at(-1)],
    queryFn: ({ signal }) =>
      api<AuditResult>(
        `/audit-events${queryString({ ...filters, cursor: cursors.at(-1), limit: 20 })}`,
        { signal }
      ),
  })
  return (
    <>
      <PageHeading
        title="操作审计"
        description="追溯已记录的管理操作与结果。"
        action={
          <Button
            variant="outline"
            disabled={audit.isFetching}
            onClick={() => {
              if (cursors.length) setCursors([])
              else void audit.refetch()
            }}
          >
            <RefreshCw size={16} />
            查看最新
          </Button>
        }
      />
      <section className="data-panel">
        <div className="panel-heading">
          <div>
            <ScrollText size={18} />
            <h2>审计记录</h2>
            <Badge>只读</Badge>
          </div>
          <span>超级管理员</span>
        </div>
        <form
          className="filter-form"
          onSubmit={(event) => {
            event.preventDefault()
            setFilters(formFilters(event.currentTarget))
            setCursors([])
          }}
        >
          <div className="filter-row">
            <Field label="操作类型" className="field-wide">
              <input
                name="eventType"
                maxLength={100}
                placeholder="精确类型，如 user.banned"
              />
            </Field>
            <Field label="操作者 ID" className="field-wide">
              <input
                name="actorUserId"
                maxLength={128}
                placeholder="输入完整用户 ID"
              />
            </Field>
            <Button type="submit">查询</Button>
          </div>
          <details className="advanced-filters">
            <summary>时间范围</summary>
            <div className="filter-row">
              <Field label="操作时间起">
                <input name="createdFrom" type="datetime-local" />
              </Field>
              <Field label="操作时间止">
                <input name="createdTo" type="datetime-local" />
              </Field>
            </div>
          </details>
        </form>
        <QueryState
          pending={audit.isPending}
          error={audit.error}
          retry={audit.refetch}
          empty={audit.data?.events.length === 0}
        />
        {audit.data && !audit.error && audit.data.events.length > 0 && (
          <div className="table-scroll">
            <table className="audit-table">
              <thead>
                <tr>
                  <th>操作时间</th>
                  <th>操作类型</th>
                  <th>操作者</th>
                  <th>目标</th>
                  <th>结果</th>
                </tr>
              </thead>
              <tbody>
                {audit.data.events.map((item) => (
                  <tr key={item.id}>
                    <td className="tabular-nums">
                      <details>
                        <summary>{dateTime(item.createdAt)}</summary>
                        <code>{item.createdAt}</code>
                      </details>
                    </td>
                    <td className="mono">{item.eventType}</td>
                    <td className="mono wrap-anywhere">{item.actorUserId}</td>
                    <td className="mono wrap-anywhere">{item.target}</td>
                    <td>
                      <Badge
                        tone={
                          item.outcome === "success" ? "positive" : "neutral"
                        }
                      >
                        {item.outcome === "success" ? "成功" : item.outcome}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {audit.data && !audit.error && (
          <div className="pagination">
            <span className="tabular-nums">
              第 {cursors.length + 1} 页 · 本页 {audit.data.events.length} 条
            </span>
            <div>
              <Button
                variant="outline"
                size="sm"
                disabled={!cursors.length || audit.isFetching}
                onClick={() => setCursors((value) => value.slice(0, -1))}
              >
                <ChevronLeft size={15} aria-hidden="true" />
                上一页
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!audit.data.nextCursor || audit.isFetching}
                onClick={() => {
                  const cursor = audit.data?.nextCursor
                  if (cursor) setCursors((value) => [...value, cursor])
                }}
              >
                下一页
                <ChevronRight size={15} aria-hidden="true" />
              </Button>
            </div>
          </div>
        )}
      </section>
      <p className="page-note">
        这里只展示已记录的事件，不代表完整操作历史。展开时间可查看保留微秒的 UTC
        原值。
      </p>
    </>
  )
}
