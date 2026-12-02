import { AdminSession } from "@/components/admin-session"
import { LoginForm } from "@/components/login-form"
import { useTheme } from "@/components/theme-provider"
import { Button } from "@/components/ui/button"
import { authClient } from "@/lib/auth-client"
import { authErrorMessage } from "@/lib/auth-errors"

export function App() {
  const { data: session, isPending, error, refetch } = authClient.useSession()
  const { theme, setTheme } = useTheme()

  return (
    <div className="min-h-svh">
      <header className="border-b">
        <div className="mx-auto flex min-h-18 max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-3 sm:px-8">
          <div className="flex items-center gap-3">
            <span className="text-lg font-semibold tracking-tight">
              Folinel
            </span>
            <span className="border-l pl-3 text-sm text-muted-foreground">
              管理后台
            </span>
          </div>
          <select
            aria-label="外观"
            value={theme}
            onChange={(event) => {
              const value = event.target.value
              if (value === "system" || value === "light" || value === "dark")
                setTheme(value)
            }}
            className="h-11 rounded-lg border bg-background px-3 text-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <option value="system">跟随系统</option>
            <option value="light">浅色外观</option>
            <option value="dark">深色外观</option>
          </select>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-5 sm:px-8">
        {isPending ? (
          <p
            role="status"
            className="py-20 text-center text-sm text-muted-foreground"
          >
            正在恢复会话…
          </p>
        ) : error ? (
          <section className="mx-auto max-w-sm space-y-6 py-16">
            <h1 className="text-2xl font-semibold">连接暂时中断</h1>
            <p role="alert" className="text-sm text-muted-foreground">
              {authErrorMessage(error)}
            </p>
            <Button className="h-11" onClick={() => void refetch()}>
              重试
            </Button>
          </section>
        ) : session ? (
          <AdminSession session={session} />
        ) : (
          <LoginForm />
        )}
      </main>
    </div>
  )
}

export default App
