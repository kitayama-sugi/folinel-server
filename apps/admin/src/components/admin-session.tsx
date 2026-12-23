import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query"
import { lazy, Suspense, useEffect, useState } from "react"
import {
  Users,
  Ticket,
  Globe2,
  ScrollText,
  LogOut,
  ArrowUpRight,
  ShieldCheck,
  PanelsTopLeft,
  Waypoints,
  Sparkles,
  ChartColumn,
  Activity,
  BellRing,
  HardDriveDownload,
} from "lucide-react"
import { api, ApiError } from "@/lib/api"
import { authClient } from "@/lib/auth-client"
import { authErrorMessage } from "@/lib/auth-errors"
import { setToken } from "@/lib/credentials"
import { roleNames } from "@/lib/models"
import type { AdminProfile } from "@/lib/admin-profile"
import { Button } from "./ui/button"
import { Appearance } from "./appearance"
import { QueryState } from "./admin-ui"
import { UsersPage } from "./users-page"
import { CodesPage } from "./codes-page"
import { DomainsPage } from "./domains-page"
import { AuditPage } from "./audit-page"
import { SiteSettingsPage } from "./site-settings-page"
import { ProviderSettingsPage } from "./provider-settings-page"
import { AiUsagePage } from "./ai-usage-page"
import { AiPromptsPage } from "./ai-prompts-page"
import { AiWalletPage } from "./ai-wallet-page"
const MetricsPage = lazy(() =>
  import("./metrics-page").then((mod) => ({ default: mod.MetricsPage }))
)
import { AlertSettingsPage } from "./alert-settings-page"
import { BackupSettingsPage } from "./backup-settings-page"
function SignOutButton() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function signOut() {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const result = await authClient.signOut()
      if (result.error && result.error.status !== 401)
        setError(authErrorMessage(result.error))
      else setToken(null)
    } catch {
      setError("退出失败，请检查网络后重试。")
    } finally {
      setBusy(false)
    }
  }
  return (
    <div>
      <Button
        variant="ghost"
        className="sign-out"
        disabled={busy}
        onClick={signOut}
      >
        <LogOut size={16} />
        {busy ? "正在退出…" : "退出登录"}
      </Button>
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
    </div>
  )
}
export function AdminSession() {
  const [revision, setRevision] = useState(0)
  const profile = useQuery({
    queryKey: ["admin-identity", revision],
    queryFn: ({ signal }) => api<AdminProfile>("/me", { signal }),
    refetchInterval: 30_000,
    refetchOnWindowFocus: "always",
  })
  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1)
    window.addEventListener("folinel:permission-changed", refresh)
    return () =>
      window.removeEventListener("folinel:permission-changed", refresh)
  }, [])
  if (profile.error instanceof ApiError && profile.error.status === 403)
    return (
      <main className="access-state">
        <ShieldCheck size={32} />
        <h1>此账号没有后台访问权限</h1>
        <p>请使用管理员或超级管理员账号登录。</p>
        <SignOutButton />
      </main>
    )
  if (profile.isPending || profile.error || !profile.data)
    return (
      <main className="access-state">
        <QueryState
          pending={profile.isPending}
          error={profile.error}
          retry={profile.refetch}
        />
        <SignOutButton />
      </main>
    )
  return (
    <Workspace
      key={`${profile.data.id}:${profile.data.role}:${revision}`}
      profile={profile.data}
    />
  )
}
const pages = [
  { id: "site", label: "官网配置", icon: PanelsTopLeft },
  { id: "ai", label: "AI 生成服务", icon: Sparkles },
  { id: "ai-usage", label: "AI 用量与成本", icon: ChartColumn },
  { id: "ai-prompts", label: "AI 任务提示词", icon: Sparkles },
  { id: "ai-wallet", label: "AI 点数钱包", icon: Ticket },
  { id: "vectors", label: "向量服务", icon: Waypoints },
  { id: "users", label: "用户管理", icon: Users },
  { id: "codes", label: "兑换码", icon: Ticket },
  { id: "domains", label: "邮箱域名", icon: Globe2 },
  { id: "metrics", label: "资源监控", icon: Activity },
  { id: "alerts", label: "运维告警", icon: BellRing },
  { id: "backups", label: "异地备份", icon: HardDriveDownload },
  { id: "audit", label: "操作审计", icon: ScrollText },
] as const
type Page = (typeof pages)[number]["id"]
function currentPage(superAdmin: boolean): Page {
  const hash = location.hash.slice(1)
  return superAdmin && pages.some((page) => page.id === hash)
    ? (hash as Page)
    : "users"
}
function Workspace({ profile }: { profile: AdminProfile }) {
  const isSuper = profile.role === "super_admin"
  const [page, setPage] = useState<Page>(() => currentPage(isSuper))
  // 身份／权限改变时创建独立缓存，防止旧账号资料或超管页面继续显示。
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: 15_000 },
          mutations: { retry: false },
        },
      })
  )
  useEffect(() => {
    const change = () => setPage(currentPage(isSuper))
    window.addEventListener("hashchange", change)
    return () => {
      window.removeEventListener("hashchange", change)
      client.clear()
    }
  }, [isSuper, client])
  const selected = pages.find((item) => item.id === page)!
  return (
    <QueryClientProvider client={client}>
      <div className="workspace">
        <aside className="sidebar">
          <a href="#users" className="brand">
            <span className="brand-mark">f</span>
            <span>
              folinel<span className="brand-caption">管理工作台</span>
            </span>
          </a>
          <div className="nav-label">工作空间</div>
          <nav aria-label="主导航">
            {pages
              .filter((item) => isSuper || item.id === "users")
              .map(({ id, label, icon: Icon }) => (
                <a
                  key={id}
                  href={`#${id}`}
                  aria-current={page === id ? "page" : undefined}
                >
                  <Icon size={18} />
                  <span>{label}</span>
                  {page === id && <span className="nav-dot" />}
                </a>
              ))}
          </nav>
          <div className="sidebar-bottom">
            <div className="identity">
              <span className="avatar">
                <ShieldCheck size={20} />
              </span>
              <div>
                <strong>{roleNames[profile.role]}</strong>
                <span title={profile.id}>ID · {profile.id.slice(0, 10)}</span>
              </div>
            </div>
            <SignOutButton />
          </div>
        </aside>
        <div className="workspace-body">
          <header className="topbar">
            <div>
              工作空间<span>/</span>
              <strong>{selected.label}</strong>
            </div>
            <Appearance />
          </header>
          <main id="main-content" className="workspace-main">
            {page === "site" ? (
              <SiteSettingsPage />
            ) : page === "vectors" || page === "ai" ? (
              <ProviderSettingsPage key={page} ai={page === "ai"} />
            ) : page === "ai-usage" ? (
              <AiUsagePage />
            ) : page === "ai-prompts" ? (
              <AiPromptsPage />
            ) : page === "ai-wallet" ? (
              <AiWalletPage />
            ) : page === "users" ? (
              <UsersPage profile={profile} />
            ) : page === "codes" ? (
              <CodesPage />
            ) : page === "domains" ? (
              <DomainsPage />
            ) : page === "metrics" ? (
              <Suspense
                fallback={
                  <QueryState pending error={null} retry={() => undefined} />
                }
              >
                <MetricsPage />
              </Suspense>
            ) : page === "alerts" ? (
              <AlertSettingsPage />
            ) : page === "backups" ? (
              <BackupSettingsPage />
            ) : (
              <AuditPage />
            )}
          </main>
          <footer className="workspace-footer">
            <span>Folinel 管理工作台</span>
            <span>
              <ArrowUpRight size={13} />
              所有操作以当前账号权限为准
            </span>
          </footer>
        </div>
      </div>
    </QueryClientProvider>
  )
}
