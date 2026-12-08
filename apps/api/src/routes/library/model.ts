import { z } from 'zod';

const uuidPattern =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const id = z.string().regex(new RegExp(`^${uuidPattern}$`));
export const version = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((s) => s.length < 19 || s <= '9223372036854775807');
const obj = z.strictObject;
const str = z.string().max(4096),
  long = z.string().max(2_000_000),
  name = z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[^\p{Cc}]+$/u);
const url = z
  .httpUrl()
  .max(8192)
  .refine((s) => {
    const u = URL.parse(s);
    return u !== null && !u.username && !u.password;
  });
const nullableUrl = url.nullable().optional();
const date = z.iso.datetime({ offset: true });
const kinds = ['article', 'image', 'video', 'audio', 'mixed', 'text'] as const;
const kind = z.enum(kinds);
const number = z.number().finite(),
  unit = number.min(0).max(1),
  uint = z.int().nonnegative();
const variant = obj({
  url,
  protocol: z.enum(['http', 'hls', 'dash']).optional(),
  mimeType: str.nullish(),
  width: uint.nullish(),
  height: uint.nullish(),
  durationMs: uint.nullish(),
  bitrate: uint.nullish(),
  codecs: str.nullish(),
  hasVideo: z.boolean().optional(),
  hasAudio: z.boolean().optional(),
  audioGroupId: str.nullish(),
  headers: z
    .record(
      z
        .string()
        .regex(/^(user-agent|referer|origin|accept|accept-language|range)$/i),
      str,
    )
    .optional(),
  backupUrls: z.array(url).max(64).optional(),
  expiresAt: date.nullish(),
});
const mediaBase = obj({
  kind: z.enum(['image', 'video', 'audio', 'animation', 'livePhoto']),
  thumbnail: nullableUrl,
  variants: z.array(variant).min(1).max(128),
});
const media = mediaBase.extend({ companionVideo: mediaBase.nullish() });
const result = obj({
  schemaVersion: z.literal(1),
  platformId: str.min(1),
  sourceVersion: str,
  contentId: str.nullish(),
  inputUrl: url,
  resolvedUrl: url,
  canonicalUrl: url,
  kind,
  title: str.optional(),
  text: long.optional(),
  html: long.nullish(),
  markdown: long.nullish(),
  author: str.nullish(),
  authorInfo: obj({
    id: str.nullish(),
    username: str.nullish(),
    displayName: str.nullish(),
    avatarUrl: nullableUrl,
    profileUrl: nullableUrl,
  }).nullish(),
  publishedAt: date.nullish(),
  cover: nullableUrl,
  media: z.array(media).max(512).optional(),
  attempts: z
    .array(obj({ stage: str, code: str }))
    .max(128)
    .optional(),
}).refine((v) => !!(v.title || v.text || v.media?.length));
const body = obj({ markdown: long, plainText: long, result });
export type Body = z.infer<typeof body>;
const meta = obj({
  title: str,
  summary: z.string().refine((s) => [...s].length <= 240),
  author: str,
  coverUrl: url.nullable(),
});
export type EntryMeta = z.infer<typeof meta> & { kind: (typeof kinds)[number] };
const anchor = obj({
  block: uint,
  text: long,
  start: uint,
  end: uint,
  id: str.optional(),
  document: str.optional(),
}).refine((a) => a.end > a.start && a.end <= a.text.length);
const selection = { quote: long, anchors: z.array(anchor).min(1).max(256) };
const paint = {
  style: z.enum(['background', 'underline', 'wavy']),
  color: z.enum(['pink', 'purple', 'blue', 'green', 'yellow']),
};
const annotation = obj({
  ...selection,
  ...paint,
  hasHighlight: z.boolean(),
  note: z.string().trim().max(65536),
});
export type AnnotationData = z.infer<typeof annotation>;
const position = obj({
  version: z.literal(1),
  block: uint,
  text: long,
  offset: uint.nullable(),
  fraction: unit,
  viewportOffset: number,
  progress: unit,
  atEnd: z.boolean(),
  id: str.optional(),
  document: str.optional(),
}).refine((p) => p.offset === null || p.offset < p.text.length);
export type Position = z.infer<typeof position>;
const guarded = { id, baseVersion: version };
export const change = z.discriminatedUnion('type', [
  obj({
    type: z.literal('folder.create'),
    id,
    name,
    parentId: id.nullable(),
    createdAt: date.optional(),
  }),
  obj({ type: z.literal('folder.rename'), ...guarded, name }),
  obj({ type: z.literal('folder.move'), ...guarded, parentId: id.nullable() }),
  obj({ type: z.literal('folder.delete'), ...guarded }),
  obj({ type: z.literal('tag.create'), id, name, createdAt: date.optional() }),
  obj({ type: z.literal('tag.rename'), ...guarded, name }),
  obj({ type: z.literal('tag.delete'), ...guarded }),
  obj({
    type: z.literal('entry.save'),
    id,
    baseVersion: version.optional(),
    savedAt: date.optional(),
    ...meta.shape,
    ...body.shape,
  }),
  obj({
    type: z.literal('entry.flags'),
    ...guarded,
    isRead: z.boolean().optional(),
    isStarred: z.boolean().optional(),
    isArchived: z.boolean().optional(),
  }).refine(
    (v) =>
      v.isRead !== undefined ||
      v.isStarred !== undefined ||
      v.isArchived !== undefined,
  ),
  obj({ type: z.literal('entry.folder'), ...guarded, folderId: id.nullable() }),
  obj({
    type: z.literal('entry.tag'),
    ...guarded,
    tagId: id,
    enabled: z.boolean(),
  }),
  obj({ type: z.literal('entry.delete'), ...guarded }),
  obj({
    type: z.literal('annotation.create'),
    id,
    entryId: id,
    createdAt: date.optional(),
    ...annotation.shape,
  }).refine((v) => v.hasHighlight || !!v.note),
  obj({
    type: z.literal('annotation.edit'),
    ...guarded,
    note: annotation.shape.note.optional(),
    hasHighlight: z.boolean().optional(),
    style: paint.style.optional(),
    color: paint.color.optional(),
    selection: obj(selection).optional(),
  }).refine((v) =>
    [v.note, v.hasHighlight, v.style, v.color, v.selection].some(
      (x) => x !== undefined,
    ),
  ),
  obj({ type: z.literal('annotation.delete'), ...guarded }),
  obj({ type: z.literal('position.save'), ...guarded, position }),
  obj({ type: z.literal('position.delete'), ...guarded }),
]);
export type Change = z.infer<typeof change>;
export const mutation = obj({
  operationId: id,
  client: obj({
    id,
    sequence: version.refine((value) => value !== '0'),
  }).optional(),
  change,
});
export const page = obj({
  afterId: id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const changesQuery = obj({
  afterVersion: version.default('0'),
  untilVersion: version.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const tagView = obj({ id, name, createdAt: date, version });
export const entryView = meta.extend({
  id,
  kind,
  canonicalUrl: url,
  sourceIdentity: z.string().nullable(),
  isRead: z.boolean(),
  isStarred: z.boolean(),
  isArchived: z.boolean(),
  folderId: id.nullable(),
  tagIds: z.array(id),
  savedAt: date,
  updatedAt: date,
  version,
});
export const entryDetail = entryView.extend({ body });
export const annotationView = annotation.extend({
  id,
  entryId: id,
  createdAt: date,
  version,
});
export const positionView = obj({
  entryId: id,
  position,
  progress: unit,
  updatedAt: date,
  version,
});
export const changePage = obj({
  changes: z.array(
    obj({
      resource: z.enum(['folder', 'tag', 'entry', 'annotation', 'position']),
      id,
      entryId: id.nullable(),
      version,
      deleted: z.boolean(),
    }),
  ),
  untilVersion: version,
  nextVersion: version,
  hasMore: z.boolean(),
});
export const receipt = obj({ id, version });
export const params = obj({ id });
export function listSchema<T extends z.ZodType>(item: T) {
  return obj({ items: z.array(item), nextId: id.nullable() });
}
export const envelope = <T extends z.ZodType>(data: T) => obj({ data });

const resource = z.enum(['folder', 'tag', 'entry', 'annotation', 'position']);
export const snapshotQuery = obj({
  version: version.optional(),
  after: z
    .string()
    .regex(new RegExp(`^(${resource.options.join('|')}):${uuidPattern}$`))
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
}).refine((q) => !q.after || q.version !== undefined);
export const snapshotView = obj({
  version,
  items: z.array(obj({ resource, id, entryId: id.nullable() })),
  nextCursor: z.string().nullable(),
});
export const folderView = obj({
  id,
  parentId: id.nullable(),
  name,
  createdAt: date,
  version,
});
