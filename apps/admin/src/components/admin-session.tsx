import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query"
import { Dialog } from "radix-ui"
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
  Menu,
  X,
  FileCode2,
  Wallet,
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

function SignOutButton({
  compact = false,
  className,
}: {
  compact?: boolean
  className?: string
}) {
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
  if (compact) {
    return (
      <Button
        variant="ghost"
        size="icon"
        className={className}
        disabled={busy}
        onClick={signOut}
        aria-label={busy ? "正在退出…" : "退出登录"}
        title={error || "退出登录"}
      >
        <LogOut size={16} aria-hidden="true" />
      </Button>
    )
  }
  return (
    <div className={className}>
      <Button
        variant="ghost"
        className="sign-out"
        disabled={busy}
        onClick={signOut}
      >
        <LogOut size={16} aria-hidden="true" />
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

type Page =
  | "users"
  | "codes"
  | "domains"
  | "audit"
  | "ai"
  | "ai-prompts"
  | "ai-usage"
  | "ai-wallet"
  | "vectors"
  | "site"
  | "metrics"
  | "alerts"
  | "backups"

interface NavItem {
  readonly id: Page
  readonly label: string
  readonly icon: typeof Users
}

interface NavGroup {
  readonly id: string
  readonly label: string
  readonly items: readonly NavItem[]
}

const navGroups: readonly NavGroup[] = [
  {
    id: "core",
    label: "账号与治理",
    items: [
      { id: "users", label: "用户管理", icon: Users },
      { id: "codes", label: "兑换码", icon: Ticket },
      { id: "domains", label: "邮箱域名", icon: Globe2 },
      { id: "audit", label: "操作审计", icon: ScrollText },
    ],
  },
  {
    id: "ai",
    label: "AI 与内容服务",
    items: [
      { id: "ai", label: "AI 生成服务", icon: Sparkles },
      { id: "ai-prompts", label: "AI 任务提示词", icon: FileCode2 },
      { id: "ai-usage", label: "AI 用量与成本", icon: ChartColumn },
      { id: "ai-wallet", label: "AI 点数钱包", icon: Wallet },
      { id: "vectors", label: "向量服务", icon: Waypoints },
    ],
  },
  {
    id: "ops",
    label: "站点与运维",
    items: [
      { id: "site", label: "官网配置", icon: PanelsTopLeft },
      { id: "metrics", label: "资源监控", icon: Activity },
      { id: "alerts", label: "运维告警", icon: BellRing },
      { id: "backups", label: "异地备份", icon: HardDriveDownload },
    ],
  },
]

const pages: readonly NavItem[] = navGroups.flatMap((group) => group.items)

function currentPage(superAdmin: boolean): Page {
  const hash = location.hash.slice(1)
  return superAdmin && pages.some((page) => page.id === hash)
    ? (hash as Page)
    : "users"
}

function SidebarNavGroups({
  isSuper,
  page,
  onNavigate,
}: {
  isSuper: boolean
  page: Page
  onNavigate?: () => void
}) {
  return (
    <nav aria-label="主导航">
      {navGroups.map((group) => {
        const visibleItems = group.items.filter(
          (item) => isSuper || item.id === "users"
        )
        if (visibleItems.length === 0) return null
        return (
          <div key={group.id} className="nav-group">
            <div className="nav-label">{group.label}</div>
            <div className="sidebar-nav">
              {visibleItems.map(({ id, label, icon: Icon }) => (
                <a
                  key={id}
                  href={`#${id}`}
                  aria-current={page === id ? "page" : undefined}
                  onClick={onNavigate}
                >
                  <Icon size={17} aria-hidden="true" />
                  <span>{label}</span>
                  {page === id && <span className="nav-dot" aria-hidden="true" />}
                </a>
              ))}
            </div>
          </div>
        )
      })}
    </nav>
  )
}

function SidebarIdentity({ profile }: { profile: AdminProfile }) {
  return (
    <div className="sidebar-bottom">
      <div className="identity">
        <span className="avatar" aria-hidden="true">
          <ShieldCheck size={18} />
        </span>
        <div>
          <strong>{roleNames[profile.role]}</strong>
          <span title={profile.id}>ID · {profile.id.slice(0, 10)}</span>
        </div>
      </div>
      <SignOutButton />
    </div>
  )
}

function Workspace({ profile }: { profile: AdminProfile }) {
  const isSuper = profile.role === "super_admin"
  const [page, setPage] = useState<Page>(() => currentPage(isSuper))
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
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
    const change = () => {
      setPage(currentPage(isSuper))
      setMobileNavOpen(false)
      window.scrollTo({ top: 0 })
    }
    window.addEventListener("hashchange", change)
    return () => {
      window.removeEventListener("hashchange", change)
      client.clear()
    }
  }, [isSuper, client])

  useEffect(() => {
    const media = window.matchMedia("(min-width: 1024px)")
    const closeOnDesktop = () => {
      if (media.matches) setMobileNavOpen(false)
    }
    media.addEventListener("change", closeOnDesktop)
    return () => media.removeEventListener("change", closeOnDesktop)
  }, [])

  const selected = pages.find((item) => item.id === page)!
  return (
    <QueryClientProvider client={client}>
      <div className="workspace">
        <aside className="sidebar">
          <div className="sidebar-header">
            <a href="#users" className="brand">
              <span className="brand-mark">f</span>
              <span>
                folinel<span className="brand-caption">管理工作台</span>
              </span>
            </a>
          </div>
          <div className="sidebar-scroll">
            <SidebarNavGroups isSuper={isSuper} page={page} />
          </div>
          <SidebarIdentity profile={profile} />
        </aside>
        <div className="workspace-body">
          <header className="topbar">
            <div className="topbar-left">
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                className="mobile-menu-trigger lg:hidden"
                aria-label="打开导航菜单"
                aria-expanded={mobileNavOpen}
                onClick={() => setMobileNavOpen(true)}
              >
                <Menu size={17} aria-hidden="true" />
              </Button>
              <div className="topbar-breadcrumb">
                <span className="topbar-workspace-label">工作空间</span>
                <span className="topbar-sep" aria-hidden="true">
                  /
                </span>
                <strong>{selected.label}</strong>
              </div>
            </div>
            <div className="topbar-right">
              <Appearance />
              <SignOutButton compact className="mobile-signout lg:hidden" />
            </div>
          </header>
          <Dialog.Root open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
            <Dialog.Portal>
              <Dialog.Overlay className="drawer-overlay" />
              <Dialog.Content className="drawer-content">
                <div className="drawer-header">
                  <a
                    href="#users"
                    className="brand"
                    onClick={() => setMobileNavOpen(false)}
                  >
                    <span className="brand-mark">f</span>
                    <span>
                      folinel<span className="brand-caption">管理工作台</span>
                    </span>
                  </a>
                  <Dialog.Close asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="关闭导航菜单"
                    >
                      <X size={18} aria-hidden="true" />
                    </Button>
                  </Dialog.Close>
                </div>
                <Dialog.Title className="sr-only">导航菜单</Dialog.Title>
                <Dialog.Description className="sr-only">
                  切换管理工作台页面或查看当前账号状态
                </Dialog.Description>
                <div className="sidebar-scroll">
                  <SidebarNavGroups
                    isSuper={isSuper}
                    page={page}
                    onNavigate={() => setMobileNavOpen(false)}
                  />
                </div>
                <SidebarIdentity profile={profile} />
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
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
              <ArrowUpRight size={13} aria-hidden="true" />
              所有操作以当前账号权限为准
            </span>
          </footer>
        </div>
      </div>
    </QueryClientProvider>
  )
}
