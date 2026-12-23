import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';

interface ResponseSchema {
  properties?: Record<string, ResponseSchema>;
  items?: ResponseSchema;
  required?: string[];
}
interface DocumentOperation {
  security?: unknown;
  requestBody?: unknown;
  responses: Record<
    string,
    {
      content: { 'application/json': { schema: ResponseSchema } };
    }
  >;
}

describe('在线 OpenAPI 文档开关', () => {
  it('生成站点管理要求 Bearer，密钥字段仅在写入时出现', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const { paths } = (await response.json()) as {
      paths: Record<string, Record<string, DocumentOperation>>;
    };
    const path = '/api/v1/admin/ai-providers';
    const security = [{ bearerAuth: [] }];
    expect(paths['/api/v1/admin/ai-usage']).toMatchObject({
      get: { security },
    });
    expect(paths['/api/v1/admin/ai-usage/cost']).toMatchObject({
      put: { security, responses: { 409: expect.any(Object) } },
    });
    expect(paths[path]).toMatchObject({ get: { security }, put: { security } });
    expect(paths[`${path}/{id}/test`]).toMatchObject({
      post: {
        security,
        responses: { 429: expect.any(Object), 503: expect.any(Object) },
      },
    });
    expect(paths[path]?.put?.requestBody).toHaveProperty(
      [
        'content',
        'application/json',
        'schema',
        'properties',
        'providers',
        'items',
        'properties',
        'apiKey',
        'writeOnly',
      ],
      true,
    );
    for (const method of ['get', 'put']) {
      const schema =
        paths[path]?.[method]?.responses[200]?.content['application/json']
          .schema;
      const fields =
        schema?.properties?.data?.properties?.providers?.items?.properties;
      expect(fields).toHaveProperty('apiKeyConfigured');
      expect(fields).not.toHaveProperty('apiKey');
      expect(fields).not.toHaveProperty('encryptedApiKey');
    }
  });
  it('官网仅公开两个匿名 GET，管理读写声明 Bearer 和修订冲突', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const { paths } = (await response.json()) as {
      paths: Record<string, Record<string, DocumentOperation>>;
    };
    for (const [url, field] of [
      ['/api/v1/pricing', 'packs'],
      ['/api/v1/releases/latest', 'artifacts'],
    ] as const) {
      const path = paths[url];
      expect(Object.keys(path ?? {})).toEqual(['get']);
      expect(path?.get?.security).toEqual([]);
      expect(
        path?.get?.responses[200]?.content['application/json'].schema.properties
          ?.data?.properties,
      ).toHaveProperty(field);
    }
    expect(paths['/api/v1/admin/site-settings']).toMatchObject({
      get: { security: [{ bearerAuth: [] }] },
      put: {
        security: [{ bearerAuth: [] }],
        requestBody: expect.any(Object),
        responses: { 409: expect.any(Object), 422: expect.any(Object) },
      },
    });
  });
  it('CRDT 本人鉴权公开 Bearer、本人库身份和拒绝契约', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const spec = (await response.json()) as { paths: Record<string, unknown> };
    expect(
      Object.keys(spec.paths).some((path) =>
        path.includes('sync-notifications'),
      ),
    ).toBe(false);
    expect(
      Object.keys(spec.paths).filter((path) =>
        path.startsWith('/api/v1/account/library'),
      ),
    ).toEqual(['/api/v1/account/library/crdt-access']);
    expect(spec.paths['/api/v1/account/library/crdt-access']).toMatchObject({
      get: {
        security: [{ bearerAuth: [] }],
        responses: {
          200: expect.any(Object),
          401: expect.any(Object),
          403: expect.any(Object),
        },
      },
    });
  });
  it('扫码登录公开五个项目入口和基础 Bearer，隐藏原生授权路由', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, unknown>;
    };
    for (const operation of ['review', 'approve', 'deny']) {
      expect(
        document.paths[`/api/v1/account/qr-login/${operation}`],
      ).toMatchObject({ post: { security: [{ bearerAuth: [] }] } });
    }
    expect(document.paths['/api/v1/auth/qr-login/requests']).toMatchObject({
      post: { responses: { 200: expect.any(Object), 429: expect.any(Object) } },
    });
    expect(document.paths['/api/v1/auth/qr-login/poll']).toMatchObject({
      post: {
        responses: {
          200: expect.any(Object),
          409: expect.any(Object),
          429: { headers: { 'Retry-After': expect.any(Object) } },
        },
      },
    });
    expect(JSON.stringify(document.paths)).not.toContain('device-token');
    expect(
      Object.keys(document.paths).some((path) =>
        path.startsWith('/api/auth/device'),
      ),
    ).toBe(false);
  });

  it('AI额度只开放本人查询、明确503且不暴露内部扣费入口', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const spec = (await response.json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const path = spec.paths['/api/v1/account/ai/wallet'];
    expect(spec.paths['/api/v1/account/ai/tasks']).toMatchObject({
      post: {
        security: [{ bearerAuth: [] }],
        responses: {
          200: { content: { 'text/event-stream': expect.any(Object) } },
          402: expect.any(Object),
          409: expect.any(Object),
          429: expect.any(Object),
        },
      },
    });
    expect(Object.keys(path ?? {})).toEqual(['get']);
    expect(path?.get).toMatchObject({
      security: [{ bearerAuth: [] }],
      responses: {
        200: expect.any(Object),
        401: expect.any(Object),
        403: expect.any(Object),
        503: expect.any(Object),
      },
    });
    for (const old of [
      '/api/v1/account/ai-points',
      '/api/v1/account/ai/chat',
      '/api/v1/account/vectors',
    ])
      expect(spec.paths[old]).toBeUndefined();
  });

  it('公开契约不包含服务器备份接口', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, unknown>;
    };
    expect(
      Object.keys(document.paths).some((path) =>
        path.startsWith('/api/v1/account/backups'),
      ),
    ).toBe(false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('密码登录与注册确认仅发布基础 Bearer，公开契约没有设备凭据', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, unknown>;
    };
    expect(document.paths['/api/auth/sign-in/email']).toMatchObject({
      post: {
        responses: {
          200: {
            headers: {
              'set-auth-token': expect.any(Object),
            },
          },
        },
      },
    });
    expect(document.paths['/api/v1/auth/verify-registration']).toMatchObject({
      post: {
        responses: {
          200: { headers: { 'set-auth-token': expect.any(Object) } },
        },
      },
    });
    expect(JSON.stringify(document.paths)).not.toContain('device-token');
    expect(JSON.stringify(document.paths)).not.toContain(
      'DEVICE_LIMIT_REACHED',
    );
    const registration = document.paths['/api/v1/auth/verify-registration'] as {
      post: {
        requestBody: {
          content: {
            'application/json': {
              schema: { properties: Record<string, unknown> };
            };
          };
        };
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  properties: { data: { properties: Record<string, unknown> } };
                };
              };
            };
          };
        };
      };
    };
    expect(
      Object.keys(
        registration.post.requestBody.content['application/json'].schema
          .properties,
      ).toSorted(),
    ).toEqual(['email', 'otp', 'password']);
    expect(
      Object.keys(
        registration.post.responses[200].content['application/json'].schema
          .properties.data.properties,
      ).toSorted(),
    ).toEqual(['token', 'user']);
    expect(document.paths).not.toHaveProperty('/api/auth/update-session');
  });

  it('原生基础会话模型没有设备字段，未知错误按项目脱敏 500 记录', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      components: {
        schemas: { Session: { properties: Record<string, unknown> } };
      };
      paths: Record<string, unknown>;
    };
    expect(document.components.schemas.Session.properties).not.toHaveProperty(
      'deviceId',
    );
    expect(document.components.schemas.Session.properties).not.toHaveProperty(
      'deviceToken',
    );
    expect(document.paths['/api/auth/get-session']).toMatchObject({
      get: {
        responses: {
          500: {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    error: {
                      properties: { code: { enum: ['INTERNAL_SERVER_ERROR'] } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  });

  it('未启用时不挂载文档页面或 JSON', async () => {
    vi.stubEnv('API_DOCS_ENABLED', 'false');
    const app = createApp();

    const page = await app.handle(new Request('http://localhost/docs'));
    const spec = await app.handle(new Request('http://localhost/docs/json'));

    expect(page.status).toBe(404);
    expect(spec.status).toBe(404);
  });

  it('设置 API_DOCS_ENABLED=true 时提供交互文档和 OpenAPI JSON', async () => {
    vi.stubEnv('API_DOCS_ENABLED', 'true');
    const app = createApp();

    const page = await app.handle(new Request('http://localhost/docs'));
    const spec = await app.handle(new Request('http://localhost/docs/json'));

    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(spec.status).toBe(200);

    const document = (await spec.json()) as {
      components: {
        schemas: Record<
          string,
          {
            description: string;
            properties: Record<string, { description: string }>;
          }
        >;
      };
      paths: Record<string, unknown>;
    };
    const { schemas } = document.components;
    for (const name of ['User', 'Session', 'Account', 'Verification']) {
      const model = schemas[name];
      expect(model?.description).toMatch(/\p{Script=Han}/u);
      for (const field of Object.values(model?.properties ?? {})) {
        expect(field.description).toMatch(/\p{Script=Han}/u);
      }
    }
    expect(document.paths).toHaveProperty('/api/v1/auth/register');
    expect(document.paths).toHaveProperty('/api/v1/auth/resend');
    expect(document.paths).toHaveProperty('/health');
    expect(document.paths).toHaveProperty('/api/auth/sign-in/email');
    expect(document.paths).toHaveProperty('/api/v1/auth/verify-registration');
    expect(document.paths).not.toHaveProperty(
      '/api/auth/email-otp/verify-email',
    );
    expect(document.paths).toHaveProperty('/api/auth/get-session');
    expect(document.paths).toHaveProperty('/api/auth/sign-out');
    expect(document.paths).not.toHaveProperty('/api/auth/sign-up/email');
    expect(
      Object.keys(document.paths).some((path) =>
        path.startsWith('/api/auth/admin/'),
      ),
    ).toBe(false);
    expect(document.paths['/api/v1/admin/me']).toMatchObject({
      get: {
        summary: 'GET /api/v1/admin/me',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': expect.any(Object),
          '401': expect.any(Object),
          '403': expect.any(Object),
        },
      },
    });
    const usersResource = document.paths['/api/v1/admin/users'];
    expect(Object.keys(usersResource as object)).toEqual(['get']);
    expect(usersResource).toMatchObject({
      get: {
        operationId: 'listAdminUsers',
        summary: 'GET /api/v1/admin/users',
        description: expect.stringContaining('超级管理员'),
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'limit',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          },
          {
            name: 'offset',
            in: 'query',
            required: false,
            schema: {
              type: 'integer',
              minimum: 0,
              maximum: 1_000_000,
              default: 0,
            },
          },
          {
            name: 'email',
            in: 'query',
            required: false,
            schema: { type: 'string', minLength: 1, maxLength: 254 },
          },
          {
            name: 'role',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['user', 'admin', 'super_admin'] },
          },
          {
            name: 'emailVerified',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['true', 'false'] },
          },
          {
            name: 'banned',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['true', 'false'] },
          },
          {
            name: 'createdFrom',
            in: 'query',
            required: false,
            schema: { type: 'string', format: 'date-time' },
          },
          {
            name: 'createdTo',
            in: 'query',
            required: false,
            schema: { type: 'string', format: 'date-time' },
          },
          {
            name: 'keyword',
            in: 'query',
            required: false,
            schema: { type: 'string', minLength: 1, maxLength: 100 },
          },
        ],
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      properties: {
                        users: {
                          type: 'array',
                          maxItems: 100,
                          items: {
                            properties: {
                              id: { type: 'string' },
                              email: { type: 'string' },
                              role: {
                                type: 'string',
                                enum: ['user', 'admin', 'super_admin'],
                              },
                              emailVerified: { type: 'boolean' },
                              banned: { type: 'boolean' },
                            },
                            required: [
                              'id',
                              'email',
                              'role',
                              'emailVerified',
                              'banned',
                            ],
                          },
                        },
                        total: { type: 'integer', minimum: 0 },
                        limit: { type: 'integer', minimum: 1, maximum: 100 },
                        offset: {
                          type: 'integer',
                          minimum: 0,
                          maximum: 1_000_000,
                        },
                      },
                      required: ['users', 'total', 'limit', 'offset'],
                    },
                  },
                  required: ['data'],
                },
              },
            },
          },
          '401': expect.any(Object),
          '403': expect.any(Object),
          '422': expect.any(Object),
          '500': expect.any(Object),
        },
      },
    });
    expect((usersResource as { get: object }).get).not.toHaveProperty(
      'requestBody',
    );
    expect(
      Object.keys(document.paths['/api/v1/admin/users/{userId}'] as object),
    ).toEqual(['get']);
    const domainPath = document.paths['/api/v1/admin/blocked-email-domains'];
    expect(domainPath).toMatchObject({
      get: {
        operationId: 'listBlockedEmailDomains',
        summary: 'GET /api/v1/admin/blocked-email-domains',
        description: expect.stringContaining('超级管理员'),
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      type: 'array',
                      items: {
                        properties: { domain: { type: 'string' } },
                        required: ['domain'],
                      },
                    },
                  },
                  required: ['data'],
                },
              },
            },
          },
          '401': expect.any(Object),
          '403': expect.any(Object),
          '500': expect.any(Object),
        },
      },
    });
    expect(Object.keys(domainPath as object)).toEqual(['get', 'post']);
    expect(domainPath).toMatchObject({
      post: {
        operationId: 'createBlockedEmailDomain',
        summary: 'POST /api/v1/admin/blocked-email-domains',
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                properties: { domain: { type: 'string' } },
                required: ['domain'],
              },
            },
          },
        },
        responses: {
          '201': expect.any(Object),
          '400': expect.any(Object),
          '401': expect.any(Object),
          '403': expect.any(Object),
          '409': expect.any(Object),
          '422': expect.any(Object),
          '500': expect.any(Object),
        },
      },
    });
    const domainResource =
      document.paths['/api/v1/admin/blocked-email-domains/{domain}'];
    expect(Object.keys(domainResource as object)).toEqual(['delete']);
    expect(domainResource).toMatchObject({
      delete: {
        operationId: 'deleteBlockedEmailDomain',
        summary: 'DELETE /api/v1/admin/blocked-email-domains/:domain',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'domain',
            in: 'path',
            required: true,
            schema: { type: 'string', maxLength: 1024 },
          },
        ],
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      properties: { domain: { type: 'string' } },
                      required: ['domain'],
                    },
                  },
                  required: ['data'],
                },
              },
            },
          },
          '401': expect.any(Object),
          '403': expect.any(Object),
          '404': expect.any(Object),
          '422': expect.any(Object),
          '500': expect.any(Object),
        },
      },
    });
    expect((domainResource as { delete: object }).delete).not.toHaveProperty(
      'requestBody',
    );
    const roleResource = document.paths['/api/v1/admin/users/{userId}/role'];
    expect(Object.keys(roleResource as object)).toEqual(['patch']);
    expect(roleResource).toMatchObject({
      patch: {
        operationId: 'changeAdminRole',
        summary: 'PATCH /api/v1/admin/users/:userId/role',
        description: expect.stringContaining('撤销'),
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'userId',
            in: 'path',
            required: true,
            schema: { type: 'string', minLength: 1, maxLength: 128 },
          },
        ],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                properties: {
                  role: {
                    enum: ['admin', 'user'],
                    type: 'string',
                  },
                },
                required: ['role'],
              },
            },
          },
        },
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      properties: {
                        id: { type: 'string' },
                        role: {
                          enum: ['admin', 'user'],
                          type: 'string',
                        },
                      },
                      required: ['id', 'role'],
                    },
                  },
                  required: ['data'],
                },
              },
            },
          },
          '400': expect.any(Object),
          '401': expect.any(Object),
          '403': expect.any(Object),
          '404': expect.any(Object),
          '409': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    error: {
                      properties: {
                        code: {
                          enum: [
                            'USER_ALREADY_ADMIN',
                            'USER_NOT_ADMIN',
                            'TARGET_USER_BANNED',
                            'TARGET_EMAIL_NOT_VERIFIED',
                          ],
                          type: 'string',
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '422': expect.any(Object),
          '500': expect.any(Object),
        },
      },
    });
    expect(
      (document.paths['/api/v1/auth/register'] as { post: { summary: string } })
        .post.summary,
    ).toBe('POST /api/v1/auth/register');
    expect(
      (document.paths['/api/v1/auth/resend'] as { post: { summary: string } })
        .post.summary,
    ).toBe('POST /api/v1/auth/resend');
    expect(
      (document.paths['/health'] as { get: { summary: string } }).get.summary,
    ).toBe('GET /health');
    expect(
      (
        document.paths['/api/v1/auth/verify-registration'] as {
          post: { summary: string; description: string };
        }
      ).post,
    ).toMatchObject({
      summary: 'POST /api/v1/auth/verify-registration',
      description: expect.stringContaining('客户端暂存的初始密码'),
    });
    const signin = (
      document.paths['/api/auth/sign-in/email'] as {
        post: {
          summary: string;
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  properties: Record<string, { description?: string }>;
                };
              };
            };
          };
        };
      }
    ).post;
    expect(signin.summary).toBe('POST /api/auth/sign-in/email');
    expect(
      signin.requestBody.content['application/json'].schema.properties
        .callbackURL?.description,
    ).toContain('Web 登录');
    expect(
      signin.requestBody.content['application/json'].schema.properties
        .rememberMe?.description,
    ).toContain('Bearer');
    expect(
      (
        document.paths['/api/v1/auth/register'] as {
          post: { responses: object };
        }
      ).post.responses,
    ).toMatchObject({ '403': expect.any(Object), '503': expect.any(Object) });
    expect(
      (document.paths['/api/v1/auth/resend'] as { post: { responses: object } })
        .post.responses,
    ).toHaveProperty('503');
  });

  it('拒绝非 true/false 的配置值', () => {
    vi.stubEnv('API_DOCS_ENABLED', 'yes');

    expect(() => createApp()).toThrow(
      'API_DOCS_ENABLED 只能设置为 true 或 false。',
    );
  });

  it('申请契约保留 Bearer、邮箱、期限与重试头，不返回申请 ID', async () => {
    const app = createApp(undefined, { docsEnabled: true });
    const response = await app.handle(
      new Request('http://localhost/docs/json'),
    );
    expect(response.status).toBe(200);
    const document = (await response.json()) as {
      paths: Record<string, unknown>;
    };
    const resource = document.paths['/api/v1/account/email-change/request'];
    expect(Object.keys(resource as object)).toEqual(['post']);
    expect(JSON.stringify(resource)).not.toContain('requestId');
    expect(resource).toMatchObject({
      post: {
        operationId: 'requestEmailChange',
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                properties: {
                  newEmail: { type: 'string', minLength: 1, maxLength: 254 },
                },
                required: ['newEmail'],
              },
            },
          },
        },
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      properties: {
                        newEmail: { type: 'string', format: 'email' },
                        expiresAt: { type: 'string', format: 'date-time' },
                      },
                      required: ['newEmail', 'expiresAt'],
                    },
                  },
                  required: ['data'],
                },
              },
            },
          },
          '400': expect.any(Object),
          '401': expect.any(Object),
          '403': expect.any(Object),
          '409': expect.any(Object),
          '422': expect.any(Object),
          '500': expect.any(Object),
          '503': expect.any(Object),
          '429': {
            headers: {
              'Retry-After': {
                schema: { type: 'string', pattern: '^[1-9][0-9]*$' },
              },
            },
          },
        },
      },
    });
    for (const path of [
      '/api/auth/email-otp/request-email-change',
      '/api/auth/email-otp/change-email',
      '/api/auth/change-email',
    ])
      expect(document.paths).not.toHaveProperty(path);
  });

  it('确认契约只接收新邮箱和六位 OTP，不要求申请 ID', async () => {
    const app = createApp(undefined, { docsEnabled: true });
    const response = await app.handle(
      new Request('http://localhost/docs/json'),
    );
    expect(response.status).toBe(200);
    const document = (await response.json()) as {
      paths: Record<string, unknown>;
    };
    const resource = document.paths['/api/v1/account/email-change/confirm'];
    expect(Object.keys(resource as object)).toEqual(['post']);
    expect(JSON.stringify(resource)).not.toContain('requestId');
    expect(resource).toMatchObject({
      post: {
        operationId: 'confirmEmailChange',
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                properties: {
                  newEmail: { type: 'string', minLength: 1, maxLength: 254 },
                  otp: {
                    type: 'string',
                    pattern: '^[0-9]{6}$',
                    minLength: 6,
                    maxLength: 6,
                  },
                },
                required: ['newEmail', 'otp'],
              },
            },
          },
        },
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      properties: {
                        id: { type: 'string' },
                        email: { type: 'string', format: 'email' },
                        emailVerified: { type: 'boolean' },
                      },
                      required: ['id', 'email', 'emailVerified'],
                    },
                  },
                  required: ['data'],
                },
              },
            },
          },
          '400': expect.any(Object),
          '401': expect.any(Object),
          '403': expect.any(Object),
          '409': expect.any(Object),
          '410': expect.any(Object),
          '422': expect.any(Object),
          '500': expect.any(Object),
          '429': {
            headers: {
              'Retry-After': {
                schema: { type: 'string', pattern: '^[1-9][0-9]*$' },
              },
            },
          },
        },
      },
    });
    expect(document.paths).not.toHaveProperty(
      '/api/auth/revoke-other-sessions',
    );
    expect(document.paths).not.toHaveProperty(
      '/api/auth/email-otp/change-email',
    );
  });

  it('注册只发码，确认要求邮箱、OTP 和密码，公开契约不提供原生绕过入口', async () => {
    const app = createApp(undefined, { docsEnabled: true });
    const response = await app.handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, { post?: Record<string, unknown> }>;
    };
    expect(document.paths['/api/v1/auth/register']).toMatchObject({
      post: {
        requestBody: {
          content: {
            'application/json': {
              schema: {
                required: ['email', 'password'],
                properties: {
                  password: { minLength: 8, maxLength: 128, writeOnly: true },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: { required: ['expiresAt', 'resendAfter'] },
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(document.paths['/api/v1/auth/verify-registration']).toMatchObject({
      post: {
        operationId: 'verifyRegistration',
        requestBody: {
          content: {
            'application/json': {
              schema: { required: ['email', 'otp', 'password'] },
            },
          },
        },
        responses: {
          '200': { headers: { 'set-auth-token': expect.any(Object) } },
          '400': expect.any(Object),
          '403': expect.any(Object),
          '409': expect.any(Object),
          '410': expect.any(Object),
          '429': expect.any(Object),
        },
      },
    });
    for (const path of [
      '/api/v1/auth/register',
      '/api/v1/auth/resend',
      '/api/v1/auth/verify-registration',
    ])
      expect(JSON.stringify(document.paths[path])).not.toMatch(
        /registrationId|requestId/,
      );
    for (const path of [
      '/api/auth/email-otp/verify-email',
      '/api/auth/sign-in/email-otp',
      '/api/auth/set-password',
      '/api/auth/reset-password',
    ])
      expect(document.paths).not.toHaveProperty(path);
  });

  it('用户查询公开明确的组合筛选及只读详情，不公开原生字段／操作符', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<
        string,
        {
          get?: {
            description: string;
            parameters: { name: string; schema: { description?: string } }[];
          };
        }
      >;
    };
    const operation = document.paths['/api/v1/admin/users']?.get;
    expect(operation?.parameters.map(({ name }) => name)).toEqual([
      'limit',
      'offset',
      'email',
      'role',
      'emailVerified',
      'banned',
      'createdFrom',
      'createdTo',
      'keyword',
    ]);
    expect(
      operation?.parameters.find(({ name }) => name === 'email')?.schema
        .description,
    ).toContain('精确');
    expect(operation?.description).toContain('精确');
    expect(Object.keys(document.paths['/api/v1/admin/users'] ?? {})).toEqual([
      'get',
    ]);
    expect(document.paths).not.toHaveProperty('/api/auth/admin/list-users');
    expect(
      Object.keys(document.paths['/api/v1/admin/users/{userId}'] ?? {}),
    ).toEqual(['get']);
  });

  it('用户详情固定十一字段，状态 PATCH 无到期／代设密码或资料编辑入口', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, Record<string, DocumentOperation>>;
    };
    const detail = document.paths['/api/v1/admin/users/{userId}'];
    expect(Object.keys(detail ?? {})).toEqual(['get']);
    const fields =
      detail?.get?.responses['200']?.content['application/json'].schema
        .properties?.data?.properties;
    expect(Object.keys(fields ?? {}).toSorted()).toEqual([
      'banExpires',
      'banReason',
      'banned',
      'createdAt',
      'email',
      'emailVerified',
      'id',
      'image',
      'name',
      'role',
      'updatedAt',
    ]);
    const status = document.paths['/api/v1/admin/users/{userId}/status'];
    expect(Object.keys(status ?? {})).toEqual(['patch']);
    expect(status).toMatchObject({
      patch: {
        security: [{ bearerAuth: [] }],
        responses: {
          '200': expect.any(Object),
          '400': expect.any(Object),
          '401': expect.any(Object),
          '403': expect.any(Object),
          '404': expect.any(Object),
          '409': expect.any(Object),
          '422': expect.any(Object),
          '500': expect.any(Object),
        },
      },
    });
    expect(JSON.stringify(status?.patch?.requestBody)).not.toMatch(
      /banExpiresIn|password|actorUserId|sessionToken/,
    );
    expect(document.paths).not.toHaveProperty('/api/auth/admin/ban-user');
    expect(document.paths).not.toHaveProperty('/api/auth/admin/unban-user');
  });

  it('公开原生用户 schema 也不宣称向本人披露停用理由', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      components: {
        schemas: { User: { properties: Record<string, unknown> } };
      };
    };
    expect(document.components.schemas.User.properties).not.toHaveProperty(
      'banReason',
    );
  });

  it('不公开本人/后台设备或会话管理，基础原生入口白名单不变', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, Record<string, DocumentOperation>>;
    };
    expect(
      Object.keys(document.paths).filter((path) =>
        /\/(sessions|devices)(\/|$)/.test(path),
      ),
    ).toEqual([]);
    const native = Object.keys(document.paths)
      .filter((path) => path.startsWith('/api/auth/'))
      .toSorted();
    expect(native).toEqual([
      '/api/auth/get-session',
      '/api/auth/sign-in/email',
      '/api/auth/sign-out',
    ]);
  });

  it('已登录改密码仅公开当前账号PATCH，密码为只写字段且不返回新凭据', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const resource = document.paths['/api/v1/account/password'];
    expect(Object.keys(resource ?? {})).toEqual(['patch']);
    expect(resource).toMatchObject({
      patch: {
        operationId: 'changeOwnPassword',
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                required: ['currentPassword', 'newPassword'],
                properties: {
                  currentPassword: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 128,
                    writeOnly: true,
                  },
                  newPassword: {
                    type: 'string',
                    minLength: 8,
                    maxLength: 128,
                    writeOnly: true,
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      required: ['changed'],
                      properties: { changed: { const: true } },
                    },
                  },
                },
              },
            },
          },
          '400': expect.any(Object),
          '401': expect.any(Object),
          '403': expect.any(Object),
          '409': expect.any(Object),
          '422': expect.any(Object),
          '429': { headers: { 'Retry-After': expect.any(Object) } },
          '500': expect.any(Object),
        },
      },
    });
    expect(document.paths).not.toHaveProperty('/api/auth/change-password');
    expect(document.paths).not.toHaveProperty(
      '/api/auth/admin/set-user-password',
    );
  });

  it('找回密码申请明确状态错误且不要求登录或流程 ID', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const resource = document.paths['/api/v1/auth/password-reset/request'];
    expect(Object.keys(resource ?? {})).toEqual(['post']);
    expect(resource).toMatchObject({
      post: {
        operationId: 'requestPasswordResetCode',
        security: [],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                required: ['email'],
                properties: {
                  email: { type: 'string', minLength: 1, maxLength: 254 },
                },
              },
            },
          },
        },
        responses: {
          '200': expect.any(Object),
          '400': expect.any(Object),
          '403': expect.any(Object),
          '404': expect.any(Object),
          '422': expect.any(Object),
          '429': expect.any(Object),
          '500': expect.any(Object),
          '503': expect.any(Object),
        },
      },
    });
    expect(JSON.stringify(resource)).not.toMatch(
      /registrationId|requestId|set-auth-token/,
    );
    for (const path of [
      '/api/auth/email-otp/request-password-reset',
      '/api/auth/email-otp/reset-password',
      '/api/auth/email-otp/check-verification-otp',
    ])
      expect(document.paths).not.toHaveProperty(path);
  });

  it('找回确认仅公开匿名POST与三个输入，密码／OTP只写，不返回会话或流程 ID', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const resource = document.paths['/api/v1/auth/password-reset/confirm'];
    expect(Object.keys(resource ?? {})).toEqual(['post']);
    expect(resource).toMatchObject({
      post: {
        operationId: 'confirmPasswordReset',
        security: [],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                required: ['email', 'otp', 'password'],
                properties: {
                  email: { type: 'string', minLength: 1, maxLength: 254 },
                  otp: {
                    type: 'string',
                    pattern: '^[0-9]{6}$',
                    minLength: 6,
                    maxLength: 6,
                    writeOnly: true,
                  },
                  password: {
                    type: 'string',
                    minLength: 8,
                    maxLength: 128,
                    writeOnly: true,
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      required: ['reset'],
                      properties: { reset: { const: true } },
                    },
                  },
                },
              },
            },
          },
          '400': expect.any(Object),
          '403': expect.any(Object),
          '404': expect.any(Object),
          '409': expect.any(Object),
          '410': expect.any(Object),
          '422': expect.any(Object),
          '429': { headers: { 'Retry-After': expect.any(Object) } },
          '500': expect.any(Object),
        },
      },
    });
    expect(JSON.stringify(resource)).not.toMatch(
      /registrationId|requestId|set-auth-token/,
    );
    for (const path of [
      '/api/auth/email-otp/reset-password',
      '/api/auth/email-otp/check-verification-otp',
      '/api/auth/reset-password',
      '/api/auth/admin/set-user-password',
    ])
      expect(document.paths).not.toHaveProperty(path);
  });
});

describe('会员与兑换码 OpenAPI 契约', () => {
  async function document() {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      paths: Record<string, Record<string, DocumentOperation>>;
    };
  }
  it.each([
    ['/api/v1/account/memberships', 'get', 'getOwnMemberships', '200'],
    [
      '/api/v1/account/memberships/redeem',
      'post',
      'redeemMembershipCode',
      '200',
    ],
    [
      '/api/v1/admin/users/{userId}/memberships',
      'get',
      'getAdminUserMemberships',
      '200',
    ],
    ['/api/v1/admin/redemption-codes', 'post', 'createRedemptionCodes', '201'],
    ['/api/v1/admin/redemption-codes', 'get', 'listRedemptionCodes', '200'],
    [
      '/api/v1/admin/redemption-codes/{codeId}',
      'get',
      'getRedemptionCode',
      '200',
    ],
    [
      '/api/v1/admin/redemption-codes/{codeId}/status',
      'patch',
      'disableRedemptionCode',
      '200',
    ],
  ])(
    '%s %s 明确 Bearer 与成功／权限／异常响应',
    async (path, method, operationId, success) => {
      const spec = await document();
      const operation = spec.paths[path ?? '']?.[method ?? ''];
      expect(operation).toMatchObject({
        operationId,
        security: [{ bearerAuth: [] }],
      });
      for (const code of [success, '401', '403', '422', '500'])
        expect(operation?.responses).toHaveProperty(code ?? '');
    },
  );
  it('会员公开Pro／Pro+状态以区分Free与有效方案，不在原生 User 或十一字段用户详情添加会员字段', async () => {
    const spec = await document();
    for (const path of [
      '/api/v1/account/memberships',
      '/api/v1/admin/users/{userId}/memberships',
    ]) {
      const fields =
        spec.paths[path]?.get?.responses['200']?.content['application/json']
          .schema.properties?.data?.properties;
      expect(Object.keys(fields ?? {}).toSorted()).toEqual([
        'memberships',
        'userId',
      ]);
      expect(fields?.memberships).toMatchObject({
        type: 'array',
        minItems: 2,
        maxItems: 2,
        items: {
          properties: {
            plan: { enum: ['pro', 'pro_plus'] },
            active: { type: 'boolean' },
          },
        },
      });
    }
    const detail =
      spec.paths['/api/v1/admin/users/{userId}']?.get?.responses['200']
        ?.content['application/json'].schema.properties?.data?.properties;
    expect(Object.keys(detail ?? {}).length).toBe(11);
    expect(detail).not.toHaveProperty('memberships');
    expect(
      Object.keys(spec.paths['/api/v1/account/memberships'] ?? {}),
    ).toEqual(['get']);
    expect(
      Object.keys(spec.paths['/api/v1/admin/users/{userId}/memberships'] ?? {}),
    ).toEqual(['get']);
  });
  it('创建契约接受Pro／Pro+天数，完整码只在创建响应出现', async () => {
    const spec = await document();
    const operation = spec.paths['/api/v1/admin/redemption-codes']?.post;
    expect(operation?.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            additionalProperties: false,
            required: ['plan', 'durationDays'],
            properties: {
              plan: { enum: ['pro', 'pro_plus'] },
              durationDays: { type: 'integer', minimum: 1, maximum: 3650 },
              count: { minimum: 1, maximum: 100, default: 1 },
            },
          },
        },
      },
    });
    const fields =
      operation?.responses['201']?.content['application/json'].schema.properties
        ?.data?.properties?.codes?.items?.properties;
    expect(Object.keys(fields ?? {}).toSorted()).toEqual(['code', 'id']);
    expect(fields?.code).toMatchObject({
      type: 'string',
      pattern: '^MEM-[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$',
    });
  });
  it('码列表公开整数分页与组合筛选，列表／详情均无秘密哈希或凭据', async () => {
    const spec = await document();
    const listing = spec.paths['/api/v1/admin/redemption-codes']?.get;
    expect(listing).toMatchObject({
      parameters: [
        {
          name: 'limit',
          in: 'query',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
        {
          name: 'offset',
          in: 'query',
          schema: {
            type: 'integer',
            minimum: 0,
            maximum: 1_000_000,
            default: 0,
          },
        },
        { name: 'plan', in: 'query' },
        { name: 'status', in: 'query' },
        { name: 'batchId', in: 'query', schema: { format: 'uuid' } },
      ],
    });
    const code =
      listing?.responses['200']?.content['application/json'].schema.properties
        ?.data?.properties?.codes?.items;
    const detail =
      spec.paths['/api/v1/admin/redemption-codes/{codeId}']?.get?.responses[
        '200'
      ]?.content['application/json'].schema.properties?.data;
    for (const model of [code, detail]) {
      expect(Object.keys(model?.properties ?? {}).toSorted()).toEqual([
        'batchId',
        'codeSuffix',
        'createdAt',
        'createdByUserId',
        'disableReason',
        'disabledAt',
        'durationDays',
        'expiresAt',
        'id',
        'plan',
        'redeemedAt',
        'redeemedByUserId',
        'status',
      ]);
      expect(JSON.stringify(model)).not.toMatch(/codeHash|token|password/);
    }
    expect(
      Object.keys(spec.paths['/api/v1/admin/redemption-codes/{codeId}'] ?? {}),
    ).toEqual(['get']);
  });
  it('核销只接收只写 code，幂等／不可用冲突和限流头完整公开', async () => {
    const spec = await document();
    const operation = spec.paths['/api/v1/account/memberships/redeem']?.post;
    expect(operation?.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            required: ['code'],
            properties: {
              code: {
                type: 'string',
                minLength: 1,
                maxLength: 128,
                writeOnly: true,
              },
            },
          },
        },
      },
    });
    expect(JSON.stringify(operation?.requestBody)).not.toMatch(
      /userId|plan|giftPoints|password/,
    );
    expect(
      operation?.responses['200']?.content[
        'application/json'
      ].schema.properties?.data?.required?.toSorted(),
    ).toEqual(['codeId', 'memberships', 'replayed', 'userId']);
    expect(
      operation?.responses['409']?.content['application/json'].schema.properties
        ?.error?.properties?.code,
    ).toMatchObject({
      enum: ['REDEMPTION_CODE_UNAVAILABLE'],
    });
    expect(operation?.responses['429']).toMatchObject({
      headers: {
        'Retry-After': { schema: { type: 'string', pattern: '^[1-9][0-9]*$' } },
      },
    });
    for (const path of [
      '/api/auth/subscription/upgrade',
      '/api/auth/redemption-codes/redeem',
      '/api/v1/account/points',
    ])
      expect(spec.paths).not.toHaveProperty(path);
  });
  it('停用契约只支持 true 和原因，不开放恢复／删除／代核销或审计修改', async () => {
    const spec = await document();
    const resource =
      spec.paths['/api/v1/admin/redemption-codes/{codeId}/status'];
    expect(Object.keys(resource ?? {})).toEqual(['patch']);
    expect(resource?.patch?.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            additionalProperties: false,
            required: ['disabled', 'reason'],
            properties: {
              disabled: { const: true },
              reason: { minLength: 1, maxLength: 500 },
            },
          },
        },
      },
    });
    for (const path of [
      '/api/v1/admin/redemption-codes/redeem',
      '/api/v1/admin/users/{userId}/points',
    ])
      expect(spec.paths).not.toHaveProperty(path);
    expect(Object.keys(spec.paths['/api/v1/admin/audit-events'] ?? {})).toEqual(
      ['get'],
    );
    const native = Object.keys(spec.paths)
      .filter((path) => path.startsWith('/api/auth/'))
      .toSorted();
    expect(native).toEqual([
      '/api/auth/get-session',
      '/api/auth/sign-in/email',
      '/api/auth/sign-out',
    ]);
  });
});
