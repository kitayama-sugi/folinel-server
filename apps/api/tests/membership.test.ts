import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { type auth, authHandler } from '../src/auth/config';
import { adminSessionAuth } from '../src/plugins/admin-access';
import { membershipResponse } from '../src/routes/memberships/model';
import * as members from '../src/routes/memberships/service';
import * as codes from '../src/routes/redemption-codes/service';
import {
  codeHash,
  generateCode,
  redemptionInput,
} from '../src/routes/redemption-codes/state';

const app = createApp(authHandler, { docsEnabled: false });
type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
const id = '11111111-1111-4111-8111-111111111111';
const secret = 'MEM-01234567-89ABCDEF-01234567-89ABCDEF';
const profile = {
  userId: 'target',
  memberships: ['pro', 'pro_plus'].map((plan) => ({
    plan: plan as 'pro' | 'pro_plus',
    active: false,
    expiresAt: null,
  })),
};
const header = { authorization: 'Bearer isolated-member-reference' };
function actor(role = 'super_admin') {
  return vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
    user: { id: 'actor', role, banned: false },
    session: { impersonatedBy: null },
  } as AuthSession);
}
function call(
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = header,
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
async function read(response: Response, status = 200) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    response.headers.has('set-cookie') ||
      response.headers.has('set-auth-token'),
  ).toBe(false);
  return response.json();
}

describe('会员与兑换码HTTP契约', () => {
  afterEach(() => vi.restoreAllMocks());
  it('本人查询只转发Bearer，不使用目标ID／角色／Cookie', async () => {
    const service = vi
      .spyOn(members, 'getOwnMemberships')
      .mockResolvedValue({ status: 'ok', data: profile });
    expect(
      await read(
        await call(
          '/api/v1/account/memberships?userId=other&role=super_admin',
          'GET',
          undefined,
          { ...header, cookie: 'ignored' },
        ),
      ),
    ).toEqual({ data: profile });
    expect(service).toHaveBeenCalledExactlyOnceWith({
      authorization: header.authorization,
    });
  });
  it.each(['admin', 'super_admin'])(
    '%s会员只读使用路径目标和服务端操作者',
    async (role) => {
      actor(role);
      const service = vi
        .spyOn(members, 'getAdminUserMemberships')
        .mockResolvedValue({ status: 'ok', data: profile });
      await read(
        await call('/api/admin/v1/users/target/memberships?actorUserId=forged'),
      );
      expect(service).toHaveBeenCalledExactlyOnceWith({
        actorUserId: 'actor',
        targetUserId: 'target',
        authorization: header.authorization,
      });
    },
  );
  it('核销只传秘密码与Bearer，客户端不能选择会员、目标或赠点', async () => {
    const service = vi.spyOn(codes, 'redeemMembershipCode').mockResolvedValue({
      status: 'ok',
      data: { ...profile, codeId: id, replayed: false },
    });
    const response = await call('/api/v1/account/memberships/redeem', 'POST', {
      code: secret,
      plan: 'lifetime',
      giftPoints: 999999,
      userId: 'other',
      role: 'super_admin',
      durationDays: 3650,
    });
    await read(response);
    const input = service.mock.calls[0]?.[0];
    expect(Object.keys(input ?? {}).toSorted()).toEqual([
      'authorization',
      'code',
    ]);
    expect(
      input?.code === secret && input.authorization === header.authorization,
    ).toBe(true);
  });
  it('超管创建只传本次规则，不接受客户端操作者，原文只从创建结果返回', async () => {
    actor();
    const service = vi.spyOn(codes, 'createRedemptionCodes').mockResolvedValue({
      status: 'ok',
      data: { batchId: id, codes: [{ id, code: secret }] },
    });
    const response = await call('/api/admin/v1/redemption-codes', 'POST', {
      plan: 'pro',
      durationDays: 30,
      count: 2,
    });
    const result = await read(response, 201);
    expect(JSON.stringify(result).includes(secret)).toBe(true);
    expect(service.mock.calls[0]?.[0].actorUserId).toBe('actor');
    expect(service.mock.calls[0]?.[0].benefit).toMatchObject({
      plan: 'pro',
      durationDays: 30,
      count: 2,
    });
  });
  it('列表解析固定分页与筛选，不透传任意排序／哈希', async () => {
    actor();
    const service = vi.spyOn(codes, 'listRedemptionCodes').mockResolvedValue({
      status: 'ok',
      data: { codes: [], total: 0, limit: 7, offset: 4 },
    });
    await read(
      await call(
        `/api/admin/v1/redemption-codes?limit=7&offset=4&plan=pro&status=available&batchId=${id}&sort=codeHash`,
      ),
    );
    expect(service).toHaveBeenCalledExactlyOnceWith({
      actorUserId: 'actor',
      authorization: header.authorization,
      limit: 7,
      offset: 4,
      plan: 'pro',
      status: 'available',
      batchId: id,
    });
  });
  it('默认分页20／0，停用固定true和原因，不开放恢复', async () => {
    actor();
    const listing = vi.spyOn(codes, 'listRedemptionCodes').mockResolvedValue({
      status: 'ok',
      data: { codes: [], total: 0, limit: 20, offset: 0 },
    });
    await read(await call('/api/admin/v1/redemption-codes'));
    expect(listing.mock.calls[0]?.[0].limit).toBe(20);
    expect(listing.mock.calls[0]?.[0].offset).toBe(0);
    const stop = vi
      .spyOn(codes, 'disableRedemptionCode')
      .mockResolvedValue({ status: 'ok', data: { id, disabled: true } });
    await read(
      await call(`/api/admin/v1/redemption-codes/${id}/status`, 'PATCH', {
        disabled: true,
        reason: '明确原因',
      }),
    );
    expect(stop).toHaveBeenCalledExactlyOnceWith({
      actorUserId: 'actor',
      authorization: header.authorization,
      codeId: id,
      disabled: true,
      reason: '明确原因',
    });
    expect(
      (
        await call(`/api/admin/v1/redemption-codes/${id}/status`, 'PATCH', {
          disabled: false,
          reason: '恢复',
        })
      ).status,
    ).toBe(422);
    expect(stop).toHaveBeenCalledTimes(1);
  });
  const adminPaths = [
    {
      method: 'POST',
      path: '/api/admin/v1/redemption-codes',
      body: { plan: 'pro', durationDays: 30 },
    },
    { method: 'GET', path: '/api/admin/v1/redemption-codes' },
    { method: 'GET', path: `/api/admin/v1/redemption-codes/${id}` },
    {
      method: 'PATCH',
      path: `/api/admin/v1/redemption-codes/${id}/status`,
      body: { disabled: true, reason: '测试停用' },
    },
  ];
  it.each(adminPaths)(
    '管理员不能通过$method $path造码／读码／停用',
    async ({ method, path, body }) => {
      actor('admin');
      const response = await call(path, method, body);
      expect(await read(response, 403)).toMatchObject({
        error: { code: 'FORBIDDEN' },
      });
    },
  );
  it.each([
    ...adminPaths,
    { method: 'GET', path: '/api/admin/v1/users/target/memberships' },
  ])(
    '匿名$method $path仍被整个管理权限边界拒绝',
    async ({ method, path, body }) => {
      expect(await read(await call(path, method, body, {}), 401)).toMatchObject(
        { error: { code: 'UNAUTHORIZED' } },
      );
    },
  );
  it.each([
    { label: '缺少计划', body: {} },
    { label: '停用Max计划', body: { plan: 'max', durationDays: 30 } },
    { label: '停用Lifetime计划', body: { plan: 'lifetime', giftPoints: 1000 } },
    { label: 'Free不需要兑换码', body: { plan: 'free', durationDays: 30 } },
    { label: '无效计划', body: { plan: 'vip', durationDays: 30 } },
    { label: '限时缺少天数', body: { plan: 'pro' } },
    { label: '买断缺少赠点', body: { plan: 'lifetime' } },
    { label: '零天数', body: { plan: 'pro', durationDays: 0 } },
    { label: '小数天数', body: { plan: 'pro', durationDays: 1.5 } },
    { label: '天数过大', body: { plan: 'pro', durationDays: 3651 } },
    { label: '零赠点', body: { plan: 'lifetime', giftPoints: 0 } },
    { label: '赠点过大', body: { plan: 'lifetime', giftPoints: 1_000_001 } },
    { label: '零数量', body: { plan: 'pro', durationDays: 30, count: 0 } },
    { label: '数量过大', body: { plan: 'pro', durationDays: 30, count: 101 } },
    { label: '正文非对象', body: null },
  ])('$label 不进入创建服务', async ({ body }) => {
    actor();
    const service = vi.spyOn(codes, 'createRedemptionCodes');
    expect(
      (await call('/api/admin/v1/redemption-codes', 'POST', body)).status,
    ).toBe(422);
    expect(service).not.toHaveBeenCalled();
  });
  it.each([
    'limit=0',
    'limit=101',
    'limit=-1',
    'limit=1.5',
    'offset=-1',
    'offset=1000001',
    'plan=vip',
    'status=unused',
    'batchId=not-uuid',
  ])('非法筛选%s不回退全量', async (query) => {
    actor();
    const service = vi
      .spyOn(codes, 'listRedemptionCodes')
      .mockResolvedValue({ status: 'invalid' });
    expect(
      await read(await call(`/api/admin/v1/redemption-codes?${query}`), 422),
    ).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(service).not.toHaveBeenCalled();
  });
  it('错误JSON脱敏400，不调用业务服务', async () => {
    const service = vi.spyOn(codes, 'redeemMembershipCode');
    const response = await app.handle(
      new Request('http://localhost/api/v1/account/memberships/redeem', {
        method: 'POST',
        headers: { ...header, 'content-type': 'application/json' },
        body: '{"code":',
      }),
    );
    expect(await read(response, 400)).toMatchObject({
      error: { code: 'INVALID_JSON' },
    });
    expect(service).not.toHaveBeenCalled();
  });
  it('未知数据库错误不回显秘密码或堆栈', async () => {
    vi.spyOn(codes, 'redeemMembershipCode').mockRejectedValue(
      new Error(secret),
    );
    const result = await read(
      await call('/api/v1/account/memberships/redeem', 'POST', {
        code: secret,
      }),
      500,
    );
    expect(result).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
    expect(JSON.stringify(result).includes(secret)).toBe(false);
  });
  it.each([
    { state: 'unauthorized', http: 401, code: 'UNAUTHORIZED' },
    { state: 'forbidden', http: 403, code: 'FORBIDDEN' },
    { state: 'unverified', http: 403, code: 'EMAIL_NOT_VERIFIED' },
    { state: 'invalid', http: 422, code: 'INVALID_REQUEST' },
    { state: 'unavailable', http: 409, code: 'REDEMPTION_CODE_UNAVAILABLE' },
  ] as const)(
    '核销失败$code固定格式、不发布凭据',
    async ({ state, http, code }) => {
      vi.spyOn(codes, 'redeemMembershipCode').mockResolvedValue({
        status: state,
      });
      expect(
        await read(
          await call('/api/v1/account/memberships/redeem', 'POST', {
            code: secret,
          }),
          http,
        ),
      ).toMatchObject({ error: { code } });
    },
  );
  it('成熟限流使用整数秒Retry-After', async () => {
    vi.spyOn(codes, 'redeemMembershipCode').mockResolvedValue({
      status: 'limited',
      retryAfter: 17,
    });
    const response = await call('/api/v1/account/memberships/redeem', 'POST', {
      code: secret,
    });
    await read(response, 429);
    expect(response.headers.get('retry-after')).toBe('17');
  });
  it.each(['missing', 'code_missing', 'already_redeemed'] as const)(
    '业务错误%s无泄露',
    async (status) => {
      const response = membershipResponse({ status });
      await read(response, status === 'already_redeemed' ? 409 : 404);
    },
  );
  it.each([
    { method: 'PATCH', path: '/api/v1/account/memberships' },
    { method: 'DELETE', path: '/api/v1/account/memberships' },
    { method: 'POST', path: '/api/admin/v1/users/target/memberships' },
    { method: 'DELETE', path: '/api/admin/v1/redemption-codes' },
    { method: 'DELETE', path: `/api/admin/v1/redemption-codes/${id}` },
    { method: 'POST', path: '/api/auth/subscription/upgrade' },
    { method: 'POST', path: '/api/auth/redemption-codes/redeem' },
    { method: 'POST', path: '/api/v1/account/points' },
  ])('未授权动作$method $path不注册', async ({ method, path }) => {
    expect((await call(path, method, { code: secret })).status).toBe(404);
  });
});

describe('标准库兑换秘密与哈希', () => {
  it('随机码与哈希规范化、长度及唯一性，不使用账号／会员ID作为秘密', () => {
    const generated = Array.from({ length: 100 }, () => generateCode());
    expect(new Set(generated).size).toBe(100);
    expect(
      generated.every(
        (code) =>
          /^MEM-[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$/.test(code) &&
          /^[a-f0-9]{64}$/.test(codeHash(code)),
      ),
    ).toBe(true);
    const normalized = redemptionInput.parse(` ${secret.toLowerCase()} `);
    expect(
      normalized === secret && codeHash(normalized) === codeHash(secret),
    ).toBe(true);
  });
  it.each([
    '',
    'MEM-1234',
    'MEM-01234567-89ABCDEF-01234567-89ABCDEG',
    'x'.repeat(129),
  ])('不合法输入不成为秘密%s', (value) => {
    expect(redemptionInput.safeParse(value).success).toBe(false);
  });
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));
