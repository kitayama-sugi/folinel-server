import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthOptions } from '../src/auth/options';

// Official in-memory adapter: no business database, accounts or SMTP are used.
function browserAuth() {
  return betterAuth({
    ...createAuthOptions({
      database: memoryAdapter({
        user: [],
        session: [],
        account: [],
        verification: [],
      }),
    }),
    // Better Auth skips origin checks under NODE_ENV=test unless explicitly enabled.
    advanced: { disableOriginCheck: false, disableCSRFCheck: false },
    onAPIError: { throw: false },
  });
}
function signInFrom(origin: string) {
  return new Request('http://127.0.0.1:8787/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
    },
    body: JSON.stringify({
      email: 'missing@example.com',
      password: 'SmokePassword123!',
    }),
  });
}

afterEach(() => vi.unstubAllEnvs());
describe('官网与管理后台浏览器来源', () => {
  it.each(['https://whispera.ink', 'https://admin.whispera.ink'])(
    '允许明确的 %s 来源通过库的来源校验，仍需正确账号密码',
    async (origin) => {
      const response = await browserAuth().handler(signInFrom(origin));
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        code: 'INVALID_EMAIL_OR_PASSWORD',
      });
      expect(response.headers.has('set-auth-token')).toBe(false);
    },
  );
  it.each([
    'https://attacker.example',
    'https://whispera.ink.attacker.example',
    'http://whispera.ink',
  ])('拒绝未受信来源 %s，不将 same-origin 声明当作授权', async (origin) => {
    const response = await browserAuth().handler(signInFrom(origin));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
    expect(response.headers.has('set-auth-token')).toBe(false);
  });
  it('支持环境变量配置的额外明确来源，并去除空值和重复项', () => {
    vi.stubEnv(
      'BETTER_AUTH_TRUSTED_ORIGINS',
      ' https://admin.whispera.ink, http://127.0.0.1:8098, ',
    );
    const options = createAuthOptions({ database: memoryAdapter({}) });
    expect(options.trustedOrigins).toEqual([
      'https://whispera.ink',
      'https://admin.whispera.ink',
      'http://127.0.0.1:8098',
    ]);
    expect(options).not.toHaveProperty('advanced.disableOriginCheck');
    expect(options).not.toHaveProperty('advanced.disableCSRFCheck');
  });
});
