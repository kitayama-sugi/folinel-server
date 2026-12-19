import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Download,
  Tags,
  Upload,
  Package,
  Coins,
  Layers,
  Files,
} from "lucide-react"
import { useState, type FormEvent, type ReactNode } from "react"
import { api } from "@/lib/api"
import {
  localDateTime,
  packs,
  platforms,
  readDraft,
  type SiteSettings,
} from "@/lib/site-settings"
import {
  Badge,
  ConfirmAction,
  Field,
  PageHeading,
  QueryState,
} from "./admin-ui"
import { Button } from "./ui/button"

const queryKey = ["site-settings"]
const endpoint = "/site-settings"

export function SiteSettingsPage() {
  const client = useQueryClient()
  const [pricing, setPricing] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [published, setPublished] = useState(false)
  const [draft, setDraft] = useState<SiteSettings>()
  const [reset, setReset] = useState(0)
  const result = useQuery({
    queryKey,
    queryFn: ({ signal }) => api<SiteSettings>(endpoint, { signal }),
    enabled: !dirty,
    staleTime: 0,
  })
  const data = result.data
  if (!data)
    return (
      <QueryState
        pending={result.isPending}
        error={result.error}
        retry={result.refetch}
      />
    )

  const revision = data.revision
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!dirty || result.isFetching || result.error || draft) return
    const form = event.currentTarget
    const invalid = form.querySelector<HTMLInputElement>("input:invalid")
    if (invalid) {
      setPricing(Boolean(invalid.closest("[data-pricing]")))
      invalid.closest("details")?.setAttribute("open", "")
      requestAnimationFrame(() => invalid.reportValidity())
      return
    }
    setDraft(readDraft(form, revision))
  }
  return (
    <>
      <PageHeading
        title="官网配置"
        description="下载和定价一起发布。请使用公开的 HTTPS 链接或以 / 开头的站内路径。"
        action={<Badge>修订 {revision}</Badge>}
      />
      <div className="mb-5 flex gap-2">
        <Button
          variant={pricing ? "outline" : "default"}
          aria-pressed={!pricing}
          onClick={() => setPricing(false)}
        >
          <Download />
          客户端下载
        </Button>
        <Button
          variant={pricing ? "default" : "outline"}
          aria-pressed={pricing}
          onClick={() => setPricing(true)}
        >
          <Tags />
          定价与支付
        </Button>
      </div>
      <form
        noValidate
        autoComplete="off"
        onSubmit={review}
        onChange={() => {
          setDirty(true)
          setPublished(false)
        }}
      >
        <fieldset
          key={`${revision}:${reset}`}
          className="min-w-0"
          disabled={result.isFetching || !!draft}
        >
          <div hidden={pricing}>
            <ReleaseFields releases={data.releases} />
          </div>
          <div hidden={!pricing} data-pricing>
            <PricingFields pricing={data.pricing} />
          </div>
        </fieldset>
        <div className="sticky bottom-0 z-10 mt-5 flex flex-wrap items-center justify-end gap-3 border-t bg-background py-4">
          <span role="status" className="mr-auto text-xs text-muted-foreground">
            {result.error
              ? "读取最新配置失败，请刷新重试"
              : dirty
                ? "有未发布的修改"
                : published
                  ? "已发布到官网"
                  : "与已发布配置一致"}
          </span>
          <Button
            type="button"
            variant="outline"
            disabled={!dirty}
            onClick={() => {
              setReset(reset + 1)
              setDirty(false)
            }}
          >
            撤销修改
          </Button>
          <Button
            type="submit"
            disabled={!dirty || result.isFetching || !!result.error}
          >
            <Upload />
            发布到官网
          </Button>
        </div>
      </form>
      {draft && (
        <ConfirmAction
          action={{
            title: "发布官网配置",
            description: `将立即更新下载页和定价页。已配置 ${Object.keys(draft.releases.artifacts).length} 个下载入口、${[draft.pricing.pro, ...Object.values(draft.pricing.packs ?? {})].filter((item) => item?.checkoutUrl).length} 个支付入口。请确认这些链接可以公开访问。`,
            label: "确认发布",
            run: async () => {
              const saved = await api<SiteSettings>(endpoint, {
                method: "PUT",
                body: draft,
              })
              client.setQueryData(queryKey, saved)
              await client.invalidateQueries({ queryKey: ["audit"] })
            },
          }}
          onClose={() => setDraft(undefined)}
          onSuccess={() => {
            setDirty(false)
            setPublished(true)
          }}
        />
      )}
    </>
  )
}

function Panel({
  title,
  icon,
  hint,
  children,
}: {
  title: string
  icon: ReactNode
  hint: string
  children: ReactNode
}) {
  return (
    <section className="data-panel mb-5">
      <div className="panel-heading flex-wrap">
        <div>
          {icon}
          <h2>{title}</h2>
        </div>
        <span>{hint}</span>
      </div>
      {children}
    </section>
  )
}

function LinkField({
  name,
  label,
  value,
  context,
}: {
  name: string
  label: string
  value?: string | null
  context?: string
}) {
  return (
    <Field label={label}>
      <input
        aria-label={context ? `${context} ${label}` : undefined}
        name={name}
        defaultValue={value ?? ""}
        maxLength={2048}
        placeholder="https://… 或 /…"
        inputMode="url"
        spellCheck={false}
        onChange={({ currentTarget }) => {
          const value = currentTarget.value.trim()
          const external =
            /^https:\/\/[^/]/i.test(value) && URL.canParse(value)
              ? new URL(value)
              : null
          const valid =
            !/[\s\\\p{Cc}]/u.test(value) &&
            (external
              ? !external.username && !external.password
              : /^\/(?!\/)/.test(value))
          currentTarget.setCustomValidity(
            !value || valid ? "" : "请填写不含凭据的 HTTPS 链接或站内路径。"
          )
        }}
      />
    </Field>
  )
}

function ReleaseFields({ releases }: Pick<SiteSettings, "releases">) {
  return (
    <>
      <Panel
        title="最新版本"
        icon={<Package size={18} />}
        hint="发布时间仅作记录，确认后立即生效"
      >
        <div className="grid gap-4 p-5 lg:grid-cols-[1fr_1.4fr_2fr]">
          <Field label="版本号">
            <input
              name="version"
              maxLength={64}
              defaultValue={releases.version ?? ""}
              placeholder="1.0.0"
            />
          </Field>
          <Field label="发布时间（本地时间）">
            <input
              name="publishedAt"
              type="datetime-local"
              step="0.001"
              max="9999-12-31T23:59:59.999"
              defaultValue={localDateTime(releases.publishedAt)}
            />
          </Field>
          <LinkField
            name="releaseNotesUrl"
            label="更新日志链接（随版本号显示）"
            value={releases.releaseNotesUrl}
          />
        </div>
      </Panel>
      <Panel
        title="安装包与应用商店"
        icon={<Files size={18} />}
        hint="清空下载链接会同时移除该平台的文件信息"
      >
        <div className="divide-y">
          {platforms.map(([key, title]) => {
            const item = releases.artifacts[key]
            return (
              <div
                key={key}
                className="grid items-center gap-3 p-5 lg:grid-cols-[11rem_1fr]"
              >
                <h3 className="font-medium">{title}</h3>
                <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_7rem]">
                  <LinkField
                    name={`${key}.url`}
                    label="下载链接"
                    context={title}
                    value={item?.url}
                  />
                  <Field label="文件名">
                    <input
                      aria-label={`${title} 文件名`}
                      name={`${key}.fileName`}
                      maxLength={255}
                      defaultValue={item?.fileName}
                      placeholder="可选"
                    />
                  </Field>
                  <Field label="文件大小">
                    <input
                      aria-label={`${title} 文件大小`}
                      name={`${key}.size`}
                      maxLength={32}
                      defaultValue={item?.size}
                      placeholder="48 MB"
                    />
                  </Field>
                  <details className="col-span-full text-xs text-muted-foreground">
                    <summary>
                      SHA-256 校验值{item?.sha256 && "（已设置）"}
                    </summary>
                    <div className="field mt-2">
                      <input
                        aria-label={`${title} SHA-256`}
                        name={`${key}.sha256`}
                        defaultValue={item?.sha256}
                        pattern="[0-9a-fA-F]{64}"
                        maxLength={64}
                        placeholder="可选，64 位十六进制字符"
                      />
                    </div>
                  </details>
                </div>
              </div>
            )
          })}
        </div>
      </Panel>
    </>
  )
}

function Choice({
  name,
  label,
  value,
}: {
  name: string
  label: string
  value?: boolean
}) {
  return (
    <Field label={label}>
      <select name={name} defaultValue={value?.toString() ?? ""}>
        <option value="">跟随官网</option>
        <option value="true">开启</option>
        <option value="false">关闭</option>
      </select>
    </Field>
  )
}

function PricingFields({ pricing }: Pick<SiteSettings, "pricing">) {
  const [hideOriginal, setHideOriginal] = useState(
    pricing.pro?.originalPrice === null
  )
  return (
    <>
      <Panel
        title="会员方案"
        icon={<Layers size={18} />}
        hint="价格留空沿用官网文案。关闭早鸟标记后，售价和原价需单独调整。"
      >
        <div className="grid gap-4 p-5 sm:grid-cols-2 xl:grid-cols-4">
          <Field label="Free 价格">
            <input
              name="free.price"
              maxLength={80}
              defaultValue={pricing.free?.price}
              placeholder="¥0"
            />
          </Field>
          <Field label="Pro 价格">
            <input
              name="pro.price"
              maxLength={80}
              defaultValue={pricing.pro?.price}
              placeholder="¥48"
            />
          </Field>
          <Choice
            label="早鸟标记"
            name="pro.earlyBirdActive"
            value={pricing.pro?.earlyBirdActive}
          />
          <div>
            <Field label="Pro 原价">
              <input
                name="pro.originalPrice"
                maxLength={80}
                defaultValue={pricing.pro?.originalPrice ?? ""}
                disabled={hideOriginal}
                placeholder={hideOriginal ? "已隐藏" : "原价 ¥68/年"}
              />
            </Field>
            <label className="mt-2 flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                className="accent-primary"
                name="hideOriginal"
                checked={hideOriginal}
                onChange={(event) => setHideOriginal(event.target.checked)}
              />
              隐藏原价
            </label>
          </div>
          <div className="col-span-full">
            <LinkField
              name="pro.checkoutUrl"
              label="Pro 支付链接"
              value={pricing.pro?.checkoutUrl}
            />
          </div>
        </div>
      </Panel>
      <Panel
        title="AI 点数包"
        icon={<Coins size={18} />}
        hint="支付链接留空时不提供购买跳转。展示价格不会更改实际扣费或权益。"
      >
        <div className="grid divide-y xl:grid-cols-3 xl:divide-x xl:divide-y-0">
          {packs.map(([key, title, price, points, unit]) => {
            const pack = pricing.packs?.[key]
            return (
              <div key={key} className="grid grid-cols-2 gap-4 p-5">
                <h3 className="col-span-full font-semibold">{title}</h3>
                <Field label="售价">
                  <input
                    aria-label={`${title} 售价`}
                    name={`${key}.price`}
                    maxLength={80}
                    defaultValue={pack?.price}
                    placeholder={price}
                  />
                </Field>
                <Field label="点数">
                  <input
                    aria-label={`${title} 点数`}
                    name={`${key}.points`}
                    maxLength={80}
                    defaultValue={pack?.points}
                    placeholder={points}
                  />
                </Field>
                <Field label="单点价格">
                  <input
                    aria-label={`${title} 单点价格`}
                    name={`${key}.unitPrice`}
                    maxLength={80}
                    defaultValue={pack?.unitPrice}
                    placeholder={unit}
                  />
                </Field>
                <Choice
                  label={`${title} 推荐`}
                  name={`${key}.featured`}
                  value={pack?.featured}
                />
                <div className="col-span-full">
                  <LinkField
                    name={`${key}.checkoutUrl`}
                    label={`${title} 支付链接`}
                    value={pack?.checkoutUrl}
                  />
                </div>
              </div>
            )
          })}
        </div>
      </Panel>
    </>
  )
}
