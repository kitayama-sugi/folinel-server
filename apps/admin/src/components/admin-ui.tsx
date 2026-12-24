import { Dialog } from "radix-ui"
import { X, RefreshCw, ChevronLeft, ChevronRight } from "lucide-react"
import { useRef, useState, type ReactNode, type FormEvent } from "react"
import { Button } from "./ui/button"

export function PageHeading({
  title,
  description,
  action,
}: {
  title: string
  description: string
  action?: ReactNode
}) {
  return (
    <div className="page-heading">
      <div className="page-heading-text">
        <div className="eyebrow">FOLINEL / ADMINISTRATION</div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {action && <div className="page-heading-action">{action}</div>}
    </div>
  )
}
export function Field({
  label,
  className,
  children,
}: {
  label: string
  className?: string
  children: ReactNode
}) {
  return (
    <label className={className ? `field ${className}` : "field"}>
      <span>{label}</span>
      {children}
    </label>
  )
}
export function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode
  tone?: "neutral" | "positive" | "danger" | "accent" | "warning"
}) {
  return <span className={`badge badge-${tone}`}>{children}</span>
}
export function QueryState({
  pending,
  error,
  retry,
  empty,
}: {
  pending: boolean
  error: Error | null
  retry: () => unknown
  empty?: boolean
}) {
  if (pending)
    return (
      <div className="empty-state" role="status">
        <RefreshCw className="loading-icon" size={20} />
        正在加载…
      </div>
    )
  if (error)
    return (
      <div className="empty-state" role="alert">
        <p>{error.message}</p>
        <Button variant="outline" onClick={() => void retry()}>
          重新加载
        </Button>
      </div>
    )
  if (empty)
    return (
      <div className="empty-state">
        <span className="empty-glyph">∅</span>
        <p>暂无符合条件的记录</p>
        <span>试试调整筛选条件。</span>
      </div>
    )
  return null
}
export function Pagination({
  total,
  offset,
  onChange,
  busy,
}: {
  total: number
  offset: number
  onChange: (offset: number) => void
  busy: boolean
}) {
  return (
    <div className="pagination">
      <span className="tabular-nums">
        共 {total} 条{total > 0 && ` · 第 ${Math.floor(offset / 20) + 1} 页`}
      </span>
      <div>
        <Button
          aria-label="上一页"
          variant="outline"
          size="sm"
          disabled={offset === 0 || busy}
          onClick={() => onChange(Math.max(0, offset - 20))}
        >
          <ChevronLeft size={15} aria-hidden="true" />
          上一页
        </Button>
        <Button
          aria-label="下一页"
          variant="outline"
          size="sm"
          disabled={offset + 20 >= total || busy}
          onClick={() => onChange(offset + 20)}
        >
          下一页
          <ChevronRight size={15} aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}
export function Modal({
  title,
  description,
  children,
  onClose,
  busy = false,
  wide = false,
}: {
  title: string
  description: string
  children: ReactNode
  onClose: () => void
  busy?: boolean
  wide?: boolean
}) {
  const content = useRef<HTMLDivElement>(null)
  const [previousFocus] = useState(() =>
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
  )
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay" />
        <Dialog.Content
          className={`modal-content ${wide ? "modal-wide" : ""}`}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            content.current?.focus()
          }}
          ref={content}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            previousFocus?.focus()
          }}
          tabIndex={-1}
        >
          <div className="modal-header">
            <div>
              <Dialog.Title>{title}</Dialog.Title>
              <Dialog.Description>{description}</Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <Button
                variant="ghost"
                size="icon"
                disabled={busy}
                aria-label="关闭"
              >
                <X size={18} aria-hidden="true" />
              </Button>
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
export type Action = {
  title: string
  description: string
  label: string
  reason?: boolean
  danger?: boolean
  run: (reason: string) => Promise<unknown>
}
export function ConfirmAction({
  action,
  onClose,
  onSuccess,
}: {
  action: Action
  onClose: () => void
  onSuccess: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const reason = String(
      new FormData(event.currentTarget).get("reason") ?? ""
    ).trim()
    if (action.reason && !reason) {
      setError("请填写原因。")
      return
    }
    setBusy(true)
    setError("")
    try {
      await action.run(reason)
      onSuccess()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败，请稍后重试。")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={action.title}
      description={action.description}
      onClose={onClose}
      busy={busy}
    >
      <form onSubmit={submit}>
        <fieldset disabled={busy}>
          {action.reason && (
            <Field label="原因">
              <textarea
                name="reason"
                required
                maxLength={500}
                rows={3}
                placeholder="填写操作原因（最多 500 字）"
              />
            </Field>
          )}
          {error && (
            <p role="alert" className="error-message">
              {error}
            </p>
          )}
          <div className="modal-footer">
            <Button type="button" variant="outline" onClick={onClose}>
              取消
            </Button>
            <Button
              type="submit"
              variant={action.danger ? "destructive" : "default"}
            >
              {busy ? "正在提交…" : action.label}
            </Button>
          </div>
        </fieldset>
      </form>
    </Modal>
  )
}
