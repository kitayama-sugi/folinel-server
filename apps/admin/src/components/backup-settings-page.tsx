import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Clock,
  CloudUpload,
  HardDriveDownload,
  Lock,
  Play,
  PlugZap,
  RefreshCw,
} from "lucide-react"
import { useState, type FormEvent } from "react"
import type {
  BackupConfigDraft,
  BackupConfigView,
  BackupProvider,
  BackupRunView,
} from "../../../api/src/routes/ops-backup/model"
import { api, dateTime } from "@/lib/api"
import {
  Badge,
  ConfirmAction,
  Field,
  PageHeading,
  QueryState,
} from "./admin-ui"
import { Button } from "./ui/button"

const PROVIDER_PRESETS: Record<
  BackupProvider,
  {
    label: string
    endpointPlaceholder: string
    defaultRegion: string
    defaultForcePathStyle: boolean
    tip: string
  }
> = {
  r2: {
    label: "Cloudflare R2",
    endpointPlaceholder: "https://<account-id>.r2.cloudflarestorage.com",
    defaultRegion: "auto",
    defaultForcePathStyle: true,
    tip: "R2 兼容 S3 API，Region 填 auto，推荐开启 Path-Style。",
  },
  oss: {
    label: "阿里云 OSS",
    endpointPlaceholder: "https://oss-cn-hangzhou.aliyuncs.com",
    defaultRegion: "oss-cn-hangzhou",
    defaultForcePathStyle: false,
    tip: "阿里云 OSS 必须使用 Virtual-Hosted-Style（关闭 Path-Style），Endpoint 填外网地域节点。",
  },
  cos: {
    label: "腾讯云 COS",
    endpointPlaceholder: "https://cos.ap-shanghai.myqcloud.com",
    defaultRegion: "ap-shanghai",
    defaultForcePathStyle: false,
    tip: "腾讯云 COS 推荐使用 Virtual-Hosted-Style，Bucket 名称需含 AppID 后缀（如 name-1250000000）。",
  },
  s3: {
    label: "AWS S3",
    endpointPlaceholder: "https://s3.us-east-1.amazonaws.com",
    defaultRegion: "us-east-1",
    defaultForcePathStyle: false,
    tip: "AWS S3 推荐使用 Virtual-Hosted-Style，Region 与 Bucket 所在区域一致。",
  },
  minio: {
    label: "MinIO（自建）",
    endpointPlaceholder: "https://minio.example.com",
    defaultRegion: "us-east-1",
    defaultForcePathStyle: true,
    tip: "自建 MinIO 需通过公网有效 HTTPS 暴露，推荐开启 Path-Style。",
  },
  custom: {
    label: "自定义 S3 兼容",
    endpointPlaceholder: "https://s3.example.com",
    defaultRegion: "us-east-1",
    defaultForcePathStyle: true,
    tip: "支持任意兼容 AWS Signature v4 的对象存储服务（Backblaze B2、Wasabi、七牛等）。",
  },
}

function formatBytes(bytes: number | null) {
  if (bytes === null || bytes === undefined) return "—"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDuration(ms: number | null) {
  if (ms === null || ms === undefined) return "—"
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

function runStatusBadge(status: BackupRunView["status"]) {
  if (status === "succeeded") return <Badge tone="positive">成功</Badge>
  if (status === "failed") return <Badge tone="danger">失败</Badge>
  if (status === "running") return <Badge tone="accent">执行中</Badge>
  return <Badge>排队中</Badge>
}

export function BackupSettingsPage() {
  const queryKey = ["/ops/backup"]
  const client = useQueryClient()
  const [dirty, setDirty] = useState(false)
  const [reset, setReset] = useState(0)
  const [providerOverride, setProviderOverride] = useState<BackupProvider>()
  const [endpointOverride, setEndpointOverride] = useState<string>()
  const [regionOverride, setRegionOverride] = useState<string>()
  const [forcePathStyleOverride, setForcePathStyleOverride] =
    useState<boolean>()
  const [encryptionOverride, setEncryptionOverride] = useState<boolean>()
  const [draft, setDraft] = useState<BackupConfigDraft>()
  const [confirmRun, setConfirmRun] = useState(false)
  const [testing, setTesting] = useState(false)
  const [notice, setNotice] = useState("")
  const [noticeTone, setNoticeTone] = useState<"info" | "error">("info")

  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api<BackupConfigView>("/ops/backup", { signal }),
    enabled: !dirty && !testing,
    staleTime: 0,
    refetchInterval: (q) => (q.state.data?.running ? 5_000 : 30_000),
  })

  const data = query.data
  if (!data) {
    return (
      <QueryState
        pending={query.isPending}
        error={query.error}
        retry={query.refetch}
      />
    )
  }

  const current = data
  const provider = providerOverride ?? current.provider
  const preset = PROVIDER_PRESETS[provider]
  const endpoint = endpointOverride ?? current.endpoint
  const region = regionOverride ?? data.region
  const forcePathStyle = forcePathStyleOverride ?? data.forcePathStyle
  const encryptionEnabled = encryptionOverride ?? data.encryptionEnabled
  const lastSuccess = data.runs.find((item) => item.status === "succeeded")
  const endpointChanged =
    data.configured &&
    endpoint.trim().replace(/\/+$/, "") !== data.endpoint

  function resetLocalOverrides() {
    setDirty(false)
    setProviderOverride(undefined)
    setEndpointOverride(undefined)
    setRegionOverride(undefined)
    setForcePathStyleOverride(undefined)
    setEncryptionOverride(undefined)
    setReset((value) => value + 1)
  }

  function handleProviderChange(next: BackupProvider) {
    const nextPreset = PROVIDER_PRESETS[next]
    setProviderOverride(next)
    setRegionOverride(nextPreset.defaultRegion)
    setForcePathStyleOverride(nextPreset.defaultForcePathStyle)
    setDirty(true)
    setNotice("")
  }

  function handleReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setNotice("")
    const form = new FormData(event.currentTarget)
    const read = (key: string) => String(form.get(key) ?? "").trim()

    const enabled = form.has("enabled")
    const bucket = read("bucket")
    const prefix = read("prefix")
    const accessKeyId = read("accessKeyId")
    const secretAccessKey = read("secretAccessKey")
    const passphrase = String(form.get("passphrase") ?? "")
    const clearPassphrase = form.has("clearPassphrase")
    const intervalHours = Number(form.get("intervalHours"))
    const retentionDays = Number(form.get("retentionDays"))
    const retentionMaxCount = Number(form.get("retentionMaxCount"))

    if (!endpoint.trim().startsWith("https://")) {
      setNoticeTone("error")
      setNotice("Endpoint 必须使用有效的公网 HTTPS 地址。")
      return
    }
    if (!current.configured && (!accessKeyId || !secretAccessKey)) {
      setNoticeTone("error")
      setNotice("首次配置对象存储时必须同时填写 Access Key ID 与 Secret Access Key。")
      return
    }
    if (endpointChanged && !secretAccessKey) {
      setNoticeTone("error")
      setNotice("更换 Endpoint 时必须重新填写 Secret Access Key。")
      return
    }
    if (encryptionEnabled) {
      if (passphrase && passphrase.length < 8) {
        setNoticeTone("error")
        setNotice("备份加密口令至少需要 8 个字符。")
        return
      }
      if (!passphrase && !current.passphraseConfigured) {
        setNoticeTone("error")
        setNotice("开启备份加密时必须填写至少 8 位的加密口令。")
        return
      }
    }

    setDraft({
      revision: current.revision,
      enabled,
      provider,
      endpoint: endpoint.trim(),
      region: region.trim(),
      bucket,
      prefix,
      forcePathStyle,
      ...(accessKeyId ? { accessKeyId } : {}),
      ...(secretAccessKey ? { secretAccessKey } : {}),
      encryptionEnabled,
      ...(passphrase ? { passphrase } : {}),
      ...(!encryptionEnabled && clearPassphrase ? { clearPassphrase: true } : {}),
      intervalHours,
      retentionDays,
      retentionMaxCount,
    })
  }

  async function handleTestConnection() {
    setTesting(true)
    setNotice("")
    try {
      const result = await api<{
        provider: BackupProvider
        bucket: string
        latencyMs: number
        checkedAt: string
        sampleObjectCount: number
      }>("/ops/backup/test", {
        method: "POST",
        timeoutMs: 20_000,
      })
      setNoticeTone("info")
      setNotice(
        `对象存储连通性验证通过（${PROVIDER_PRESETS[result.provider].label} / ${result.bucket}，耗时 ${result.latencyMs} ms，检测到 ${result.sampleObjectCount} 个示例对象）。`
      )
    } catch (error) {
      setNoticeTone("error")
      setNotice(
        error instanceof Error ? error.message : "对象存储连接测试失败。"
      )
    } finally {
      setTesting(false)
    }
  }

  return (
    <>
      <PageHeading
        title="异地热备份"
        description="对账号库（folinel.sqlite）与 CRDT 内容库（library.sqlite）执行 WAL 安全在线热备，打包校验并上传至任意 S3 兼容对象存储。"
        action={
          <Badge
            tone={
              data.running
                ? "accent"
                : data.configured && data.enabled
                  ? "positive"
                  : "neutral"
            }
          >
            {data.running
              ? "备份执行中"
              : !data.configured
                ? "未配置"
                : data.enabled
                  ? `定时已启用 · 修订 ${data.revision}`
                  : `定时已暂停 · 修订 ${data.revision}`}
          </Badge>
        }
      />

      <section className="data-panel mb-5">
        <div className="panel-heading">
          <div>
            <HardDriveDownload size={17} />
            <h2>运行概览与手动操作</h2>
            {data.pendingTrigger && <Badge tone="warning">已触发等待执行</Badge>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!data.configured || dirty || testing}
              title={
                dirty ? "请先保存或撤销当前表单修改" : undefined
              }
              onClick={() => void handleTestConnection()}
            >
              <PlugZap size={14} />
              {testing ? "正在校验…" : "测试存储连接"}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!data.configured || dirty || testing || data.running}
              onClick={() => setConfirmRun(true)}
            >
              <Play size={14} />
              {data.running ? "任务执行中…" : "立即备份一次"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={dirty || query.isFetching}
              onClick={() => void query.refetch()}
            >
              <RefreshCw
                size={14}
                className={query.isFetching ? "loading-icon" : undefined}
              />
              刷新
            </Button>
          </div>
        </div>
        <div className="stat-strip">
          <div className="stat-item">
            <span className="stat-item-label">存储目标</span>
            <strong className="stat-item-value">
              {data.configured
                ? `${PROVIDER_PRESETS[data.provider].label} · ${data.bucket}`
                : "尚未配置"}
            </strong>
          </div>
          <div className="stat-item">
            <span className="stat-item-label">最近成功备份</span>
            <strong className="stat-item-value tabular-nums">
              {lastSuccess
                ? `${dateTime(lastSuccess.finishedAt)}（${formatBytes(lastSuccess.sizeBytes)}）`
                : "暂无记录"}
            </strong>
          </div>
          <div className="stat-item">
            <span className="stat-item-label">备份加密</span>
            <strong className="stat-item-value">
              {data.encryptionEnabled ? "AES-256-CBC 已启用" : "未加密（仅 gzip）"}
            </strong>
          </div>
          <div className="stat-item">
            <span className="stat-item-label">保留策略</span>
            <strong className="stat-item-value tabular-nums">
              每 {data.intervalHours} 小时 · 保留 {data.retentionDays} 天 / 最多{" "}
              {data.retentionMaxCount} 份
            </strong>
          </div>
        </div>
      </section>

      {notice && (
        <p
          role={noticeTone === "error" ? "alert" : "status"}
          className={noticeTone === "error" ? "error-banner" : "status-banner"}
        >
          {notice}
        </p>
      )}

      <form
        autoComplete="off"
        onSubmit={handleReview}
        onChange={() => {
          if (!dirty) setDirty(true)
        }}
      >
        <fieldset
          key={`${data.revision}:${reset}`}
          className="min-w-0"
          disabled={Boolean(draft) || testing || query.isFetching}
        >
          <section className="data-panel mb-5">
            <div className="panel-heading">
              <div>
                <CloudUpload size={17} />
                <h2>S3 兼容对象存储</h2>
              </div>
              {data.secretConfigured && (
                <Badge tone="positive">
                  密钥已加密保存（{data.accessKeyHint}）
                </Badge>
              )}
            </div>
            <div className="form-grid p-4 sm:p-5">
              <Field label="存储服务商模板">
                <select
                  name="provider"
                  value={provider}
                  onChange={(event) =>
                    handleProviderChange(event.target.value as BackupProvider)
                  }
                >
                  {(Object.keys(PROVIDER_PRESETS) as BackupProvider[]).map(
                    (key) => (
                      <option key={key} value={key}>
                        {PROVIDER_PRESETS[key].label}
                      </option>
                    )
                  )}
                </select>
              </Field>

              <Field label="Endpoint（HTTPS 地址）">
                <input
                  type="url"
                  name="endpoint"
                  required
                  maxLength={512}
                  value={endpoint}
                  onChange={(event) => {
                    setEndpointOverride(event.target.value)
                    setDirty(true)
                  }}
                  placeholder={preset.endpointPlaceholder}
                />
              </Field>

              <Field label="Region">
                <input
                  name="region"
                  required
                  maxLength={64}
                  value={region}
                  onChange={(event) => {
                    setRegionOverride(event.target.value)
                    setDirty(true)
                  }}
                  placeholder={preset.defaultRegion}
                />
              </Field>

              <Field label="Bucket 名称">
                <input
                  name="bucket"
                  required
                  minLength={3}
                  maxLength={63}
                  defaultValue={data.bucket}
                  placeholder="例如：folinel-prod-backups"
                />
              </Field>

              <Field label="对象路径前缀">
                <input
                  name="prefix"
                  maxLength={128}
                  defaultValue={data.prefix}
                  placeholder="folinel/"
                />
              </Field>

              <label className="check-field self-end">
                <input
                  type="checkbox"
                  name="forcePathStyle"
                  checked={forcePathStyle}
                  onChange={(event) => {
                    setForcePathStyleOverride(event.target.checked)
                    setDirty(true)
                  }}
                />
                使用 Path-Style 寻址（推荐 R2 / MinIO 开启，OSS / COS 关闭）
              </label>

              <Field
                label={
                  data.accessKeyHint
                    ? `Access Key ID（当前：${data.accessKeyHint}）`
                    : "Access Key ID（密文存储）"
                }
              >
                <input
                  type="password"
                  name="accessKeyId"
                  required={!data.configured}
                  maxLength={512}
                  placeholder={
                    data.configured ? "已保存，留空保持不变" : "填写 Access Key ID"
                  }
                />
              </Field>

              <Field label="Secret Access Key（密文存储，不回显）">
                <input
                  type="password"
                  name="secretAccessKey"
                  required={!data.configured || endpointChanged}
                  maxLength={512}
                  placeholder={
                    endpointChanged
                      ? "更换 Endpoint 时必须重新填写"
                      : data.secretConfigured
                        ? "已加密保存，留空保持不变"
                        : "填写 Secret Access Key"
                  }
                />
              </Field>

              <p className="full-width text-xs leading-6 text-muted-foreground">
                {preset.tip} 建议在云厂商控制台为该 Bucket 分配仅限{" "}
                <code className="inline-code">
                  PutObject / ListBucket / DeleteObject
                </code>{" "}
                的最小权限密钥。
              </p>
            </div>
          </section>

          <section className="data-panel mb-5">
            <div className="panel-heading">
              <div>
                <Clock size={17} />
                <h2>定时计划、保留与归档加密</h2>
              </div>
            </div>
            <div className="form-grid items-center p-4 sm:p-5">
              <label className="check-field">
                <input
                  type="checkbox"
                  name="enabled"
                  defaultChecked={data.enabled}
                />
                启用自动定时异地热备
              </label>

              <Field label="自动备份间隔（小时，1–168）">
                <input
                  type="number"
                  name="intervalHours"
                  required
                  min={1}
                  max={168}
                  defaultValue={data.intervalHours}
                />
              </Field>

              <Field label="保留天数（1–365 天）">
                <input
                  type="number"
                  name="retentionDays"
                  required
                  min={1}
                  max={365}
                  defaultValue={data.retentionDays}
                />
              </Field>

              <Field label="最大保留份数（1–200 份，始终至少保留最新 1 份）">
                <input
                  type="number"
                  name="retentionMaxCount"
                  required
                  min={1}
                  max={200}
                  defaultValue={data.retentionMaxCount}
                />
              </Field>

              <label className="check-field">
                <input
                  type="checkbox"
                  name="encryptionEnabled"
                  checked={encryptionEnabled}
                  onChange={(event) => {
                    setEncryptionOverride(event.target.checked)
                    setDirty(true)
                  }}
                />
                <Lock size={14} className="shrink-0" />
                启用 OpenSSL AES-256-CBC 归档加密（PBKDF2-SHA256）
              </label>

              <div className="space-y-2">
                <Field label="加密口令（至少 8 位，请务必另行离线妥善保管）">
                  <input
                    type="password"
                    name="passphrase"
                    minLength={8}
                    maxLength={256}
                    required={encryptionEnabled && !data.passphraseConfigured}
                    placeholder={
                      data.passphraseConfigured
                        ? "已加密保存口令，留空保持不变"
                        : encryptionEnabled
                          ? "请输入至少 8 位加密口令"
                          : "未开启加密时可留空"
                    }
                  />
                </Field>
                {!encryptionEnabled && data.passphraseConfigured && (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input type="checkbox" name="clearPassphrase" />
                    同时清除已保存的历史口令
                  </label>
                )}
              </div>

              <p className="full-width text-xs leading-6 text-muted-foreground">
                加密归档后缀为 <code className="inline-code">.tar.gz.enc</code>
                ，离线恢复解密命令：{" "}
                <code className="inline-code">
                  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -md sha256
                  -in backup.tar.gz.enc -out backup.tar.gz
                </code>
              </p>
            </div>
          </section>

          <div className="sticky-action-bar mb-5">
            <span className="sticky-action-status">
              {dirty
                ? "有未保存的备份配置修改"
                : data.configured
                  ? `已同步 · 修订 ${data.revision}`
                  : "尚未保存对象存储配置"}
            </span>
            {dirty && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  resetLocalOverrides()
                  setNotice("")
                }}
              >
                撤销未保存修改
              </Button>
            )}
            <Button type="submit" disabled={!dirty}>
              保存备份配置
            </Button>
          </div>
        </fieldset>
      </form>

      <section className="data-panel">
        <div className="panel-heading">
          <div>
            <h2>最近备份记录（最多保留 50 条）</h2>
            <Badge>{data.runs.length} 条</Badge>
          </div>
          <span>失败将自动通过运维告警渠道通知</span>
        </div>

        {data.runs.length === 0 ? (
          <p className="p-6 text-center text-sm text-muted-foreground">
            尚无备份执行记录。保存对象存储配置并测试通过后，可点击上方「立即备份一次」进行首次验证。
          </p>
        ) : (
          <div className="table-scroll">
            <table className="audit-table">
              <thead>
                <tr>
                  <th>开始时间</th>
                  <th>触发方式</th>
                  <th>状态</th>
                  <th className="col-num">归档大小</th>
                  <th className="col-num">耗时</th>
                  <th>详情</th>
                </tr>
              </thead>
              <tbody>
                {data.runs.map((run) => (
                  <tr key={run.id}>
                    <td className="tabular-nums">{dateTime(run.startedAt)}</td>
                    <td>{run.trigger === "manual" ? "手动" : "定时"}</td>
                    <td>{runStatusBadge(run.status)}</td>
                    <td className="mono col-num">
                      {formatBytes(run.sizeBytes)}
                      {run.encrypted ? " 🔒" : ""}
                    </td>
                    <td className="mono col-num">
                      {formatDuration(run.durationMs)}
                    </td>
                    <td>
                      {run.error ? (
                        <span className="text-xs text-destructive">
                          {run.error}
                        </span>
                      ) : run.objectKey ? (
                        <details>
                          <summary className="mono cursor-pointer text-xs">
                            {run.objectKey}
                          </summary>
                          <div className="mt-2 space-y-1 text-xs text-muted-foreground">
                            {run.sha256 && (
                              <div className="mono wrap-anywhere">
                                SHA-256: {run.sha256}
                              </div>
                            )}
                            {run.databases.length > 0 && (
                              <div>
                                数据库：
                                {run.databases
                                  .map(
                                    (dbInfo) =>
                                      `${dbInfo.name} (${formatBytes(dbInfo.snapshotBytes)})`
                                  )
                                  .join(" + ")}
                              </div>
                            )}
                            {run.prunedCount > 0 && (
                              <div>已自动清理旧备份：{run.prunedCount} 份</div>
                            )}
                          </div>
                        </details>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          处理中…
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {draft && (
        <ConfirmAction
          action={{
            title: "保存异地热备配置",
            description: `即将保存修订 ${draft.revision + 1}（${PROVIDER_PRESETS[draft.provider].label} / ${draft.bucket}，自动备份${draft.enabled ? `每 ${draft.intervalHours} 小时` : "已暂停"}）并同步至主机备份服务。`,
            label: "确认保存",
            run: async () => {
              const saved = await api<BackupConfigView>("/ops/backup", {
                method: "PUT",
                body: draft,
              })
              client.setQueryData(queryKey, saved)
              resetLocalOverrides()
              setNoticeTone("info")
              setNotice(
                `备份配置已保存（修订 ${saved.revision}）。建议点击「测试存储连接」验证凭证与权限。`
              )
            },
          }}
          onClose={() => setDraft(undefined)}
          onSuccess={() => void query.refetch()}
        />
      )}

      {confirmRun && (
        <ConfirmAction
          action={{
            title: "立即执行异地热备份",
            description: `将立即唤醒主机备份服务，对 folinel.sqlite 与 library.sqlite 进行在线热备并上传至 ${data.bucket}。备份过程不中断线上读写。`,
            label: "立即执行",
            run: async () => {
              const result = await api<{ runId: string; queuedAt: string }>(
                "/ops/backup/run",
                { method: "POST" }
              )
              setNoticeTone("info")
              setNotice(
                `手动备份任务已下发（任务 ID：${result.runId.slice(0, 8)}，时间 ${dateTime(result.queuedAt)}），页面将每 5 秒自动刷新进度。`
              )
            },
          }}
          onClose={() => setConfirmRun(false)}
          onSuccess={() => void query.refetch()}
        />
      )}
    </>
  )
}
