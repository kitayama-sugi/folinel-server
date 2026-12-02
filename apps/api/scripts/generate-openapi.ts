import { writeFile } from 'node:fs/promises';
import { URL } from 'node:url';

// OpenAPI 生成只构造路由；使用占位配置，绝不连接数据库或 SMTP。
process.env.BETTER_AUTH_SECRET ??=
  'openapi-generation-secret-at-least-32-characters';
process.env.BETTER_AUTH_URL ??= 'http://127.0.0.1:8787';

const { createApp } = await import('../src/app');

// 本地只构造路由并启用 OpenAPI 供生成脚本读取，不连接数据库或 SMTP。
const documentationApp = createApp(undefined, { docsEnabled: true });

const response = await documentationApp.handle(
  new Request('http://localhost/docs/json'),
);

if (!response.ok) {
  throw new Error('OpenAPI 生成失败。');
}

const document = await response.json();
const output = new URL('../../../docs/api/openapi.json', import.meta.url);
await writeFile(output, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
console.info('已更新 docs/api/openapi.json。');
