import { z } from 'zod';

const label = (max = 80) => z.string().trim().min(1).max(max);
const link = z
  .string()
  .max(2048)
  .refine((value) => {
    if (/[\s\\\p{Cc}]/u.test(value)) return false;
    if (value.startsWith('/')) return !value.startsWith('//');
    if (!/^https:\/\/[^/]/i.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password;
  })
  .describe('公开 HTTPS 链接或以单个 / 开头的站内路径，不含凭据。');

const artifact = z
  .strictObject({
    url: link,
    fileName: label(255).optional(),
    size: label(32).optional(),
    sha256: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/)
      .optional(),
  })
  .optional();
export const releasesModel = z.strictObject({
  version: label(64).nullable(),
  publishedAt: z.iso.datetime({ offset: true }).max(35).nullish(),
  releaseNotesUrl: link.nullish(),
  artifacts: z.strictObject({
    'macos-arm64': artifact,
    'macos-x64': artifact,
    'windows-x64': artifact,
    'windows-arm64': artifact,
    'linux-appimage': artifact,
    'linux-deb': artifact,
    'ios-app-store': artifact,
    'android-apk': artifact,
    'android-google-play': artifact,
  }),
});

const price = label().optional();
const pack = z
  .strictObject({
    price,
    points: label().optional(),
    unitPrice: label().optional(),
    featured: z.boolean().optional(),
    checkoutUrl: link.nullish(),
  })
  .optional();
export const pricingModel = z.strictObject({
  free: z.strictObject({ price }).optional(),
  pro: z
    .strictObject({
      price,
      originalPrice: label()
        .nullish()
        .describe('省略时沿用官网原价，null 隐藏原价。'),
      earlyBirdActive: z.boolean().optional(),
      checkoutUrl: link.nullish(),
    })
    .optional(),
  packs: z.strictObject({ small: pack, medium: pack, large: pack }).optional(),
});

export const settingsModel = z.strictObject({
  revision: z.int().nonnegative(),
  releases: releasesModel,
  pricing: pricingModel,
});
export type SiteSettings = z.infer<typeof settingsModel>;
