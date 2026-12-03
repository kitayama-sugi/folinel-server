import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useState, useSyncExternalStore } from "react"
import { AdminSession } from "@/components/admin-session"
import { LoginForm } from "@/components/login-form"
import { Appearance } from "@/components/appearance"
import { getToken, subscribeToken } from "@/lib/credentials"

function AuthenticatedApp() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: 15_000 },
          mutations: { retry: false },
        },
      })
  )
  return (
    <QueryClientProvider client={client}>
      <AdminSession />
    </QueryClientProvider>
  )
}
export default function App() {
  const token = useSyncExternalStore(subscribeToken, getToken)
  if (token) return <AuthenticatedApp key={token} />
  return (
    <div className="login-layout">
      <header className="login-header">
        <a href="/" className="brand">
          <span className="brand-mark">f</span>
          <span>
            folinel<span className="brand-caption">管理工作台</span>
          </span>
        </a>
        <Appearance />
      </header>
      <main className="login-main">
        <div className="login-intro">
          <span className="eyebrow">FOLINEL CONSOLE</span>
          <h1>
            让每一份专注，
            <br />
            都有序发生。
          </h1>
          <p>
            管理账号、会员与服务配置。
            <br />
            一个清晰、安静的工作空间。
          </p>
          <span className="login-rule" />
        </div>
        <div className="login-card">
          <LoginForm />
        </div>
      </main>
      <footer className="login-footer">
        Folinel 管理后台<span>仅限授权管理账号访问</span>
      </footer>
    </div>
  )
}
