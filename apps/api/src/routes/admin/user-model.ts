import { t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { forbiddenModel, unauthorizedModel } from '../../plugins/admin-access';

export const userParams = t.Object({
  userId: t.String({
    minLength: 1,
    maxLength: 128,
    description: '目标内部用户 ID，精确匹配、保留大小写，不用邮箱代替。',
  }),
});
const userFields = {
  id: t.String({ description: '用户内部 ID。' }),
  email: t.String({ description: '用户邮箱。' }),
  role: t.Union(
    [t.Literal('user'), t.Literal('admin'), t.Literal('super_admin')],
    { description: '当前单一角色。' },
  ),
  emailVerified: t.Boolean({ description: '邮箱是否已验证。' }),
  banned: t.Boolean({ description: '账号是否停用；数据库 null 按 false。' }),
};
export const userQuery = t.Object(
  {
    limit: t.Optional(
      t.Integer({
        minimum: 1,
        maximum: 100,
        default: 20,
        description: '每页数量，默认 20，最多 100。',
      }),
    ),
    offset: t.Optional(
      t.Integer({
        minimum: 0,
        maximum: 1_000_000,
        default: 0,
        description: '跳过数量，不保证跨请求快照。',
      }),
    ),
    email: t.Optional(
      t.String({
        minLength: 1,
        maxLength: 254,
        description: 'trim／小写后完整邮箱精确匹配；空或非法值 422。',
      }),
    ),
    role: t.Optional(userFields.role),
    emailVerified: t.Optional(
      t.Union([t.Literal('true'), t.Literal('false')], {
        description: '邮箱验证筛选，仅 true／false。',
      }),
    ),
    banned: t.Optional(
      t.Union([t.Literal('true'), t.Literal('false')], {
        description: '停用筛选，仅 true／false；false 包括数据库 null。',
      }),
    ),
    createdFrom: t.Optional(
      t.String({
        minLength: 1,
        maxLength: 64,
        format: 'date-time',
        description: '带时区 ISO 8601，注册时间大于等于此值。',
      }),
    ),
    createdTo: t.Optional(
      t.String({
        minLength: 1,
        maxLength: 64,
        format: 'date-time',
        description:
          '带时区 ISO 8601，注册时间小于等于此值；不能早于 createdFrom。',
      }),
    ),
    keyword: t.Optional(
      t.String({
        minLength: 1,
        maxLength: 100,
        description:
          'trim 后非空；姓名或邮箱不区分大小写的字面包含，不支持通配符。',
      }),
    ),
  },
  { additionalProperties: true },
);
export const userPageModel = t.Object({
  data: t.Object({
    users: t.Array(t.Object(userFields), {
      maxItems: 100,
      description: '过滤及授权范围内按 ID 升序的本页记录，固定五字段。',
    }),
    total: t.Integer({
      minimum: 0,
      description: '同一只读快照中符合授权范围和全部筛选的总数。',
    }),
    limit: t.Integer({ minimum: 1, maximum: 100 }),
    offset: t.Integer({ minimum: 0, maximum: 1_000_000 }),
  }),
});
export const userDetailModel = t.Object({
  data: t.Object({
    ...userFields,
    name: t.String({ description: '显示名称，作为普通文本展示。' }),
    image: t.Union([t.String(), t.Null()], {
      description: '头像地址，可为 null。',
    }),
    createdAt: t.String({ format: 'date-time', description: '注册时间。' }),
    updatedAt: t.String({
      format: 'date-time',
      description: '资料最后更新时间。',
    }),
    banReason: t.Union([t.String(), t.Null()], {
      description: '仅向获准管理者披露的停用原因；恢复后 null。',
    }),
    banExpires: t.Union([t.String({ format: 'date-time' }), t.Null()], {
      description: '存量停用到期资料；新停用固定 null，仅手动恢复。',
    }),
  }),
});
export const userStatusBody = t.Union([
  t.Object(
    {
      banned: t.Literal(true),
      reason: t.String({
        minLength: 1,
        maxLength: 500,
        description: '停用理由；trim 后必须非空，不能进入日志或错误。',
      }),
    },
    { additionalProperties: true },
  ),
  t.Object({ banned: t.Literal(false) }, { additionalProperties: true }),
]);
export const readErrors = {
  401: unauthorizedModel,
  403: forbiddenModel,
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};
