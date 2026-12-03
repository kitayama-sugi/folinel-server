import {
  type ElysiaOpenAPIConfig,
  openapi,
  type toOpenAPISchema,
} from '@elysia/openapi';
import { authOpenApiSchema } from '../auth/config';
import { DEVICE_TOKEN_PATTERN } from '../auth/login-devices';

type DocumentPaths = NonNullable<
  NonNullable<ElysiaOpenAPIConfig['documentation']>['paths']
>;

interface OpenApiOptions {
  enabled: boolean;
  additionalPaths: ReturnType<typeof toOpenAPISchema>['paths'];
}

export function readDocsEnabled(): boolean {
  const value = process.env.API_DOCS_ENABLED;
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('API_DOCS_ENABLED 只能设置为 true 或 false。');
}

const documentedAuthRoutes = new Set([
  'POST /sign-in/email',
  'GET /get-session',
  'POST /sign-out',
]);

const authOperationCopy: Record<
  string,
  { summary: string; description: string }
> = {
  '/sign-in/email': {
    summary: 'POST /api/auth/sign-in/email',
    description:
      '使用邮箱和密码登录。新安装省略 X-Device-Token，同设备重登复用此前保存的设备凭据。免费最多 2 台，有效 Pro 不限；超限拒绝新设备，同设备只保留新会话。事务提交后才返回 Cookie、set-auth-token 及 set-device-token，正文保持 Better Auth 原生契约。',
  },
  '/get-session': {
    summary: 'GET /api/auth/get-session',
    description:
      '使用 Bearer token 或原生 Cookie 查询当前登录用户和会话；未登录时返回空结果。未绑定旧会话需重登；Pro 到期后认证检查保留最近登录 2 台并撤销其余，续费不复活旧会话。',
  },
  '/sign-out': {
    summary: 'POST /api/auth/sign-out',
    description: '撤销当前会话并退出登录。',
  },
};

const authDescriptionTranslations: Record<string, string> = {
  'API Key authentication via cookie': '通过 Cookie 进行身份验证。',
  'Bearer token authentication': '通过 Bearer token 进行身份验证。',
  'Get the current session': '获取当前会话。',
  'Sign out the current user': '退出当前账户。',
  'Sign in with email and password': '使用邮箱和密码登录。',
  'Verify email with OTP': '使用邮箱验证码完成验证。',
  Success: '请求成功。',
  'Success - Returns either session details or redirect URL':
    '登录成功，返回会话信息；设置回调地址时同时返回跳转目标。',
  'Bad Request. Usually due to missing parameters, or invalid parameters.':
    '请求参数缺失或无效。',
  'Unauthorized. Due to missing or invalid authentication.':
    '未登录或身份凭据无效。',
  'Forbidden. You do not have permission to access this resource or to perform this action.':
    '当前账户无权执行此操作。',
  'Not Found. The requested resource was not found.': '请求的资源不存在。',
  'Too Many Requests. You have exceeded the rate limit. Try again later.':
    '请求过于频繁，请稍后重试。',
  'Internal Server Error. This is a problem with the server that you cannot fix.':
    '服务器暂时不可用，请稍后重试。',
  'Indicates if the verification was successful': '邮箱验证码是否验证成功。',
  'Session token if autoSignInAfterVerification is enabled, otherwise null':
    '启用验证后自动登录时返回的会话 token；否则为 null。',
  'Session token': '会话 token。',
  'Session response when idToken is provided': '登录成功后返回的会话信息。',
  'Email address to verify': '待验证的邮箱地址。',
  'OTP to verify': '邮件中收到的六位验证码。',
  'Email of the user': '用户邮箱地址。',
  'Password of the user': '用户密码。',
  'Callback URL to use as a redirect for email verification':
    '登录后的回调地址（可选）。主要用于浏览器登录后跳转；Flutter 等原生客户端通常省略，以直接读取会话 token。',
  'If this is false, the session will not be remembered. Default is `true`.':
    '是否记住会话，默认 true；设为 false 时，服务端会话有效期为 24 小时。适用于 Web 和 Bearer 客户端；不会自动删除客户端保存的 token。',
  'The URL to redirect to after provider logout': '退出后跳转的地址。',
  'Return the provider logout URL without redirecting':
    '只返回退出跳转地址，不自动跳转。',
  'State to pass to the provider logout endpoint':
    '传递给身份提供方退出接口的状态值。',
  'Provider logout URL when RP-initiated logout is available':
    '支持身份提供方退出时返回的退出地址。',
  'Whether the client should redirect to the provider logout URL':
    '客户端是否应跳转到身份提供方的退出地址。',
};

function localizeAuthDocument(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) localizeAuthDocument(item);
    return;
  }
  if (!value || typeof value !== 'object') return;

  const record = value as Record<string, unknown>;
  if (typeof record.description === 'string') {
    record.description =
      authDescriptionTranslations[record.description] ?? record.description;
  }

  for (const child of Object.values(record)) localizeAuthDocument(child);
}

function projectErrorDocument(code: string, description: string) {
  return {
    description,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', enum: [code] },
                message: { type: 'string' },
              },
            },
          },
        },
      },
    },
  };
}

const authPaths = Object.fromEntries(
  Object.entries(authOpenApiSchema.paths).flatMap(([path, operations]) => {
    const copy = authOperationCopy[path];
    if (!copy) return [];

    const secured = path === '/get-session' || path === '/sign-out';
    const documentedMethods = Object.entries(operations).filter(([method]) =>
      documentedAuthRoutes.has(`${method.toUpperCase()} ${path}`),
    );
    if (documentedMethods.length === 0) return [];

    const documentedOperations = Object.fromEntries(
      documentedMethods.map(([method, operation]) => [
        method,
        (() => {
          const localized = structuredClone(operation) as Record<
            string,
            unknown
          >;
          localizeAuthDocument(localized);

          const requestBody = localized.requestBody as
            | {
                content?: Record<string, { schema?: Record<string, unknown> }>;
              }
            | undefined;
          const requestProperties = requestBody?.content?.['application/json']
            ?.schema?.properties as
            | Record<string, { description?: string }>
            | undefined;
          if (path === '/sign-in/email' && requestProperties) {
            if (requestProperties.callbackURL) {
              requestProperties.callbackURL.description =
                '可选的登录后回调地址，主要用于 Web 登录成功后的页面跳转。Flutter 等原生客户端通常省略此字段，直接保存返回的 token。';
            }
            if (requestProperties.rememberMe) {
              requestProperties.rememberMe.description =
                '是否记住会话，默认 true。设为 false 时，服务端会话有效期为 24 小时。适用于 Web 和 Bearer 客户端；不会自动删除客户端保存的 token。';
            }
          }

          const responses: Record<
            string,
            Record<string, unknown>
          > = Object.fromEntries(
            Object.entries(localized.responses as Record<string, unknown>).map(
              ([status, response]) => [
                status,
                {
                  ...(response as Record<string, unknown>),
                  description:
                    status === '200'
                      ? '请求成功。'
                      : ((response as Record<string, unknown>).description ??
                        '请求失败。'),
                },
              ],
            ),
          );
          responses['500'] = projectErrorDocument(
            'INTERNAL_SERVER_ERROR',
            '库、数据库或提交失败，由项目边界脱敏处理，不回显参数或原始异常。',
          );
          if (path === '/sign-in/email') {
            localized.parameters = [
              ...(Array.isArray(localized.parameters)
                ? localized.parameters
                : []),
              {
                in: 'header',
                name: 'X-Device-Token',
                required: false,
                description:
                  '当前账号在本安装保存的设备凭据；新安装省略。仅此头能提交设备秘密，不能用公开设备 ID、角色或 Cookie 代替。',
                schema: {
                  type: 'string',
                  pattern: DEVICE_TOKEN_PATTERN,
                  writeOnly: true,
                },
              },
            ];
            responses['200'] = {
              ...responses['200'],
              headers: {
                'set-auth-token': {
                  description: 'Better Auth 官方签名 Bearer。',
                  schema: { type: 'string', minLength: 1 },
                },
                'set-device-token': {
                  description:
                    '已提交的安装凭据，客户端按账号安全保存，不能用于单独登录，不放入正文或日志。',
                  schema: { type: 'string', pattern: DEVICE_TOKEN_PATTERN },
                },
              },
            };
            responses['409'] = {
              description:
                '免费账号已有 2 台其他有效登录设备，不自动挤掉旧设备。',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['code', 'message'],
                    properties: {
                      code: { type: 'string', enum: ['DEVICE_LIMIT_REACHED'] },
                      message: { type: 'string' },
                    },
                  },
                },
              },
            };
            responses['422'] = projectErrorDocument(
              'INVALID_REQUEST',
              '设备凭据请求头格式无效。',
            );
          }

          return {
            ...localized,
            summary: copy.summary,
            description: copy.description,
            responses,
            tags: ['认证'],
            security: secured ? [{ bearerAuth: [] }] : [],
          };
        })(),
      ]),
    );

    return [[`/api/auth${path}`, documentedOperations]];
  }),
);

const authComponents = structuredClone(authOpenApiSchema.components);
localizeAuthDocument(authComponents);

const authModelDescriptions: Record<
  string,
  { description: string; fields: Record<string, string> }
> = {
  User: {
    description: '用户资料。密码登录和查询会话的响应会返回此模型。',
    fields: {
      id: '用户的唯一标识。',
      name: '用户显示名称。',
      email: '用户的邮箱地址。',
      emailVerified: '用户是否已完成邮箱验证。',
      image: '用户头像地址。',
      role: '账号当前角色，取值为 user、admin 或 super_admin。',
      banned: '账号是否被停用。',
      banExpires: '存量停用到期资料；新停用固定为空，只能手动恢复。',
    },
  },
  Session: {
    description: '用户的登录会话。查询当前会话时会返回此模型。',
    fields: {
      id: '会话的唯一标识。',
      token:
        '会话记录中的原始令牌。发送 Bearer 请求时使用密码登录／注册确认的 `set-auth-token`，或扫码领取响应的 `data.token`。',
      ipAddress: '创建会话时记录的客户端 IP 地址。',
      userAgent: '创建会话时记录的客户端 User-Agent。',
      impersonatedBy: '来源于代登录时记录的操作者用户 ID。',
      deviceId: '服务端登记的安装实例 ID，客户端不能用此公开 ID 伪造设备关联。',
    },
  },
  Account: {
    description: '服务端保存的账户记录，用于关联用户和登录凭据。',
    fields: {
      id: '账户记录的唯一标识。',
      accountId: '该登录方式下的账户标识。',
      providerId: '登录提供方标识。邮箱密码登录使用 `credential`。',
      accessToken: '登录提供方签发的访问令牌。',
      refreshToken: '登录提供方签发的刷新令牌。',
      idToken: '登录提供方签发的身份令牌。',
      accessTokenExpiresAt: '访问令牌的过期时间。',
      refreshTokenExpiresAt: '刷新令牌的过期时间。',
      scope: '登录提供方授予的权限范围。',
      password: '邮箱密码账户的密码哈希。',
    },
  },
  DeviceCode: {
    description: '服务端保存的临时扫码授权记录，公开接口仅返回扫码契约的投影。',
    fields: {
      id: '授权请求的内部标识，仅用于关联与审计。',
      deviceCode: '仅发起桌面保存的私有码，不进入二维码、URL 或日志。',
      userCode: '手机扫描的随机授权码，不能单独领取桌面会话。',
      status: '请求状态：pending、approved 或 denied。',
      lastPolledAt: '上次轮询时间，用于持久校验轮询间隔。',
      pollingInterval: '轮询间隔，内部存储单位为毫秒。',
      clientId: '服务端固定的 Folinel 桌面客户端标识。',
      scope: '官方插件预留字段，本项目不接受客户端指定。',
    },
  },
  Verification: {
    description: '服务端保存的临时验证记录，用于邮箱验证码等验证流程。',
    fields: {
      id: '验证记录的唯一标识。',
      identifier: '用于查找验证记录的标识，包含验证用途和目标。',
      value:
        '服务端保存的验证数据。邮箱验证码以哈希形式保存，记录也包含尝试次数。',
    },
  },
};

const commonModelFields: Record<string, string> = {
  userId: '关联用户的唯一标识。',
  createdAt: '记录的创建时间。',
  updatedAt: '记录的最后更新时间。',
  expiresAt: '记录的过期时间。',
};

const authModelSchemas = Object.fromEntries(
  Object.entries(authComponents.schemas).map(([name, schema]) => {
    const model = authModelDescriptions[name];
    if (!model) return [name, schema];

    const properties = Object.fromEntries(
      Object.entries(schema.properties).map(([field, property]) => {
        const description = model.fields[field] ?? commonModelFields[field];
        return [field, description ? { ...property, description } : property];
      }),
    );
    // 库 1.7.18 的生成器仍列出 returned:false 字段；公开 User 与实际原生输出一致。
    if (name === 'User') delete properties.banReason;
    return [name, { ...schema, description: model.description, properties }];
  }),
);

export function createOpenApiPlugin({
  enabled,
  additionalPaths,
}: OpenApiOptions) {
  return openapi({
    enabled,
    path: '/docs',
    documentation: {
      info: {
        title: 'Folinel API',
        version: '0.0.0',
        description: 'Folinel API。认证原生路由遵循 Better Auth 契约。',
      },
      servers: [{ url: '/' }],
      // Better Auth generator 的 schema 类型比 OpenAPI 标准声明宽，运行时结构兼容。
      components: { ...authComponents, schemas: authModelSchemas } as never,
      // 公开生成器声明仍为 OpenAPI 3.0，插件配置却要求 3.0／3.1 交集；实际结构另由全文契约测试验证。
      paths: { ...authPaths, ...additionalPaths } as DocumentPaths,
      tags: [
        {
          name: '认证',
          description: '邮箱注册、验证、登录、会话与退出接口',
        },
        { name: '基础', description: '无需登录的基础接口' },
        { name: '管理', description: '使用管理账号访问的接口' },
        {
          name: '内容库',
          description: '本人文章、归类、批注、阅读位置与跨设备同步',
        },
        { name: '账户', description: '当前登录账号的安全资料操作' },
        {
          name: '会员',
          description:
            'Free／Pro 会员及 Pro 兑换码；Free 最多两台设备，有效 Pro 不限。响应不缓存，不开放支付。',
        },
      ],
    },
  });
}
