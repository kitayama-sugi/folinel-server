import { useEffect, useState } from "react"

import { LoginForm } from "@/components/login-form"
import { Button } from "@/components/ui/button"
import { loadAdminProfile, type AdminResult } from "@/lib/admin-profile"
import { authClient } from "@/lib/auth-client"
import { authErrorMessage } from "@/lib/auth-errors"

type Session = typeof authClient.$Infer.Session

function SignOutButton({ label = "退出登录" }: { label?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function signOut() {
    setBusy(true)
    setError("")
    let retryAfter: string | null = null
    try {
      const result = await authClient.signOut({
        fetchOptions: {
          onError: ({ response }) => {
            retryAfter = response.headers.get("Retry-After")
          },
        },
      })
      if (result.error) setError(authErrorMessage(result.error, retryAfter))
    } catch {
      setError("退出失败，请检查网络后重试。")
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-3">
      <Button
        variant="outline"
        className="h-11"
        disabled={busy}
        onClick={signOut}
      >
        {busy ? "正在退出…" : label}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

export function AdminSession({ session }: { session: Session }) {
  const [attempt, setAttempt] = useState(0)
  const [checked, setChecked] = useState<{
    session: Session
    attempt: number
    result: AdminResult
  }>()

  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(10_000),
    ])
    loadAdminProfile(signal).then(
      (result) => {
        if (!controller.signal.aborted) setChecked({ session, attempt, result })
      },
      () => {
        if (!controller.signal.aborted)
          setChecked({
            session,
            attempt,
            result: {
              status: "error",
              message: "暂时无法连接服务，请检查网络后重试。",
            },
          })
      }
    )
    return () => controller.abort()
  }, [session, attempt])

  // 会话变化时立即隐藏旧身份，迟到的请求不能覆盖新账号的结果。
  if (checked?.session !== session || checked.attempt !== attempt) {
    return (
      <p
        role="status"
        className="py-20 text-center text-sm text-muted-foreground"
      >
        正在验证管理权限…
      </p>
    )
  }
  const result = checked.result
  if (result.status === "signed-out")
    return <LoginForm notice="会话已过期，请重新登录。" />
  if (result.status === "forbidden" || result.status === "error") {
    return (
      <section
        className="mx-auto max-w-sm space-y-6 py-16"
        aria-labelledby="access-title"
      >
        <h1 id="access-title" className="text-2xl font-semibold">
          {result.status === "forbidden" ? "无法进入管理后台" : "连接暂时中断"}
        </h1>
        <p
          role="alert"
          className="text-sm leading-relaxed text-muted-foreground"
        >
          {result.status === "forbidden"
            ? "此账号没有管理后台访问权限，请使用管理员账号登录。"
            : result.message}
        </p>
        <div className="flex flex-wrap items-start gap-3">
          {result.status === "error" && (
            <Button className="h-11" onClick={() => setAttempt(attempt + 1)}>
              重试
            </Button>
          )}
          <SignOutButton label="退出并切换账号" />
        </div>
      </section>
    )
  }
  const { profile } = result
  return (
    <section
      className="mx-auto max-w-2xl py-10 sm:py-16"
      aria-labelledby="account-title"
    >
      <div className="mb-10 flex flex-wrap items-start justify-between gap-5">
        <div className="space-y-2">
          <h1
            id="account-title"
            className="text-2xl font-semibold tracking-tight"
          >
            当前账号
          </h1>
          <p className="text-sm text-muted-foreground">
            已登录 Folinel 管理后台。
          </p>
        </div>
        <SignOutButton />
      </div>
      <dl className="divide-y rounded-xl border px-5 sm:px-6">
        <div className="grid gap-2 py-5 sm:grid-cols-[7rem_1fr]">
          <dt className="text-sm text-muted-foreground">名称</dt>
          <dd className="min-w-0 text-sm wrap-anywhere">{profile.name}</dd>
        </div>
        <div className="grid gap-2 py-5 sm:grid-cols-[7rem_1fr]">
          <dt className="text-sm text-muted-foreground">邮箱</dt>
          <dd className="min-w-0 text-sm wrap-anywhere">{profile.email}</dd>
        </div>
        <div className="grid gap-2 py-5 sm:grid-cols-[7rem_1fr]">
          <dt className="text-sm text-muted-foreground">角色</dt>
          <dd className="text-sm">管理员</dd>
        </div>
      </dl>
    </section>
  )
}
