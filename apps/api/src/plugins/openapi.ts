import { type ElysiaOpenAPIConfig, openapi } from '@elysia/openapi';
import { authOpenApiSchema } from '../auth/config';
import {
  authModelDescriptions,
  authOperationCopy,
  commonModelFields,
  documentedAuthRoutes,
  localizeAuthDocument,
} from './openapi-auth-i18n';

type DocumentPaths = NonNullable<
  NonNullable<ElysiaOpenAPIConfig['documentation']>['paths']
>;

interface OpenApiOptions {
  enabled: boolean;
}

export function readDocsEnabled(): boolean {
  const value = process.env.API_DOCS_ENABLED;
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('API_DOCS_ENABLED 只能设置为 true 或 false。');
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
            responses['200'] = {
              ...responses['200'],
              headers: {
                'set-auth-token': {
                  description: 'Better Auth 官方签名 Bearer。',
                  schema: { type: 'string', minLength: 1 },
                },
              },
            };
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

export function createOpenApiPlugin({ enabled }: OpenApiOptions) {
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
      paths: { ...authPaths } as DocumentPaths,
      tags: [
        {
          name: '认证',
          description: '邮箱注册、验证、登录、会话与退出接口',
        },
        { name: '基础', description: '无需登录的基础接口' },
        { name: '管理', description: '使用管理账号访问的接口' },
        {
          name: '内容库',
          description:
            '复核本人会话并获取 CRDT 内容库身份，内容推拉与通知由同步服务处理。',
        },
        { name: '账户', description: '当前登录账号的安全资料操作' },
        {
          name: '会员',
          description:
            'Free／Pro／Pro+ 会员及兑换码。响应不缓存，不开放支付或设备台数限制。',
        },
      ],
    },
  });
}
