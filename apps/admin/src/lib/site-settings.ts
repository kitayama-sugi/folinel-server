import type { SiteSettings } from "../../../api/src/routes/site-settings/model"

export type { SiteSettings }
export const platforms = [
  ["macos-arm64", "macOS · Apple 芯片"],
  ["macos-x64", "macOS · Intel"],
  ["windows-x64", "Windows · x64"],
  ["windows-arm64", "Windows · ARM64"],
  ["linux-appimage", "Linux · AppImage"],
  ["linux-deb", "Linux · DEB"],
  ["ios-app-store", "iOS · App Store"],
  ["android-apk", "Android · APK"],
  ["android-google-play", "Android · Google Play"],
] as const
export const packs = [
  ["small", "小包", "¥6", "100 点", "¥0.06 / 点"],
  ["medium", "中包", "¥18", "450 点", "¥0.04 / 点"],
  ["large", "大包", "¥48", "1,400 点", "¥0.034 / 点"],
] as const

export function localDateTime(value?: string | null) {
  if (!value) return ""
  const date = new Date(value)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, -1)
}

// 空白表示沿用官网默认值；false 和 null 分别表示明确关闭和隐藏原价。
function overrides<T extends object>(fields: T) {
  return Object.values(fields).some((value) => value !== undefined)
    ? fields
    : undefined
}

export function readDraft(
  form: HTMLFormElement,
  revision: number
): SiteSettings {
  const data = new FormData(form)
  const text = (name: string) =>
    String(data.get(name) ?? "").trim() || undefined
  const flag = (name: string) =>
    text(name) === undefined ? undefined : text(name) === "true"
  const publishedAt = text("publishedAt")
  const artifacts: SiteSettings["releases"]["artifacts"] = {}
  for (const [key] of platforms) {
    const url = text(`${key}.url`)
    if (url)
      artifacts[key] = {
        url,
        fileName: text(`${key}.fileName`),
        size: text(`${key}.size`),
        sha256: text(`${key}.sha256`),
      }
  }
  const offers: NonNullable<SiteSettings["pricing"]["packs"]> = {}
  for (const [key] of packs) {
    offers[key] = overrides({
      price: text(`${key}.price`),
      points: text(`${key}.points`),
      unitPrice: text(`${key}.unitPrice`),
      featured: flag(`${key}.featured`),
      checkoutUrl: text(`${key}.checkoutUrl`),
    })
  }
  return {
    revision,
    releases: {
      version: text("version") ?? null,
      publishedAt: publishedAt ? new Date(publishedAt).toISOString() : null,
      releaseNotesUrl: text("releaseNotesUrl") ?? null,
      artifacts,
    },
    pricing: {
      free: overrides({ price: text("free.price") }),
      pro: overrides({
        price: text("pro.price"),
        originalPrice: data.has("hideOriginal")
          ? null
          : text("pro.originalPrice"),
        earlyBirdActive: flag("pro.earlyBirdActive"),
        checkoutUrl: text("pro.checkoutUrl"),
      }),
      packs: overrides(offers),
    },
  }
}
