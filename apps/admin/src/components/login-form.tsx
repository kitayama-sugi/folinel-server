import { EyeIcon, EyeOffIcon } from "lucide-react"
import { useState, type FormEvent } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { authClient } from "@/lib/auth-client"
import { getDeviceToken, saveDeviceToken, setToken } from "@/lib/credentials"
import { authErrorMessage } from "@/lib/auth-errors"

export function LoginForm({ notice }: { notice?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [showPassword, setShowPassword] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const fields = new FormData(form)
    setBusy(true)
    setError("")
    const email = String(fields.get("email")).trim().toLowerCase()
    const deviceToken = getDeviceToken(email)
    let authToken: string | null = null
    let retryAfter: string | null = null
    try {
      const result = await authClient.signIn.email(
        {
          email,
          password: String(fields.get("password")),
          rememberMe: true,
        },
        {
          headers: deviceToken ? { "X-Device-Token": deviceToken } : {},
          onSuccess: ({ response }) => {
            authToken = response.headers.get("set-auth-token")
            const device = response.headers.get("set-device-token")
            if (device) saveDeviceToken(email, device)
          },
          onError: ({ response }) => {
            retryAfter = response.headers.get("Retry-After")
          },
        }
      )
      if (result.error) setError(authErrorMessage(result.error, retryAfter))
      else if (authToken) {
        form.reset()
        setToken(authToken)
      } else setError("登录响应缺少会话凭据，请检查代理响应头。")
    } catch {
      setError("暂时无法连接服务，请稍后重试。")
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="mx-auto w-full max-w-sm py-12 sm:py-20"
      aria-labelledby="login-title"
    >
      <div className="mb-8 space-y-3">
        <h1 id="login-title" className="text-2xl font-semibold tracking-tight">
          登录管理后台
        </h1>
        <p className="text-sm leading-relaxed text-muted-foreground">
          使用管理员账号继续。
        </p>
      </div>
      {notice && (
        <p role="status" className="mb-6 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      <form onSubmit={submit} aria-busy={busy}>
        <fieldset disabled={busy} className="space-y-5">
          <div className="space-y-2">
            <Label htmlFor="email">邮箱</Label>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={254}
              className="h-11"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">密码</Label>
            <div className="relative">
              <Input
                id="password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                required
                minLength={8}
                maxLength={128}
                className="h-11 pr-12"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute top-0 right-0 size-11"
                aria-label={showPassword ? "隐藏密码" : "显示密码"}
                aria-pressed={showPassword}
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? (
                  <EyeOffIcon aria-hidden="true" />
                ) : (
                  <EyeIcon aria-hidden="true" />
                )}
              </Button>
            </div>
          </div>
          {error && (
            <p
              role="alert"
              className="text-sm leading-relaxed text-destructive"
            >
              {error}
            </p>
          )}
          <Button type="submit" className="h-11 w-full">
            {busy ? "正在登录…" : "登录"}
          </Button>
        </fieldset>
      </form>
    </section>
  )
}
