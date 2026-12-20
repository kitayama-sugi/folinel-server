import { APIError } from 'better-auth/api';
import { count, eq, lte } from 'drizzle-orm';
import { z } from 'zod';
import { createTransactionAuth } from '../../auth/config';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { type Database, db } from '../../db/sqlite/runtime';
import { deviceCode } from '../../db/sqlite/schema';
import {
  consumeQrLimit,
  qrCreationLimiter,
  qrPollingLimiter,
  qrReviewLimiter,
  requireQrActor,
  requireQrApproval,
  writeQrAudit,
} from './access';
import { QrLoginError, qrKnownError } from './errors';

type LoginClientId = 'folinel-desktop' | 'folinel-extension';
const desktopClientId: LoginClientId = 'folinel-desktop';
export const extensionClientId: LoginClientId = 'folinel-extension';
export const QR_USER_CODE_PATTERN = '^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{32}$';
export const QR_DEVICE_CODE_PATTERN = '^[a-zA-Z0-9]{40}$';
const userCodeInput = z.string().regex(new RegExp(QR_USER_CODE_PATTERN));
const deviceCodeInput = z.string().regex(new RegExp(QR_DEVICE_CODE_PATTERN));
const generatedInput = z.object({
  device_code: deviceCodeInput,
  user_code: userCodeInput,
  verification_uri_complete: z.string(),
  expires_in: z.literal(300),
  interval: z.literal(5),
});
const tokenInput = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  token_type: z.literal('Bearer'),
});
function parseCode(input: string, schema: typeof userCodeInput) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new QrLoginError('INVALID_REQUEST');
  return parsed.data;
}
function assertUsable(
  row: typeof deviceCode.$inferSelect | undefined,
  clientId: LoginClientId,
) {
  if (!row || row.clientId !== clientId)
    throw new QrLoginError('QR_LOGIN_INVALID');
  if (row.expiresAt.getTime() <= Date.now())
    throw new QrLoginError('QR_LOGIN_EXPIRED');
  return row;
}
async function findUserCode(
  tx: SqliteTransaction,
  userCode: string,
  clientId: LoginClientId,
) {
  const [row] = await tx
    .select()
    .from(deviceCode)
    .where(eq(deviceCode.userCode, userCode));
  return assertUsable(row, clientId);
}

// 两类客户端只复用官方授权和事务规则，请求码不能跨客户端使用。
export async function createQrLogin(
  database: Database = db,
  clientId: LoginClientId = desktopClientId,
) {
  await consumeQrLimit(qrCreationLimiter, 'create');
  return database.transaction(async (tx) => {
    await tx.delete(deviceCode).where(lte(deviceCode.expiresAt, new Date()));
    const [total] = await tx.select({ value: count() }).from(deviceCode);
    if (!total || total.value >= 1000)
      throw new QrLoginError('RATE_LIMITED', 60);
    const scoped = createTransactionAuth(tx, {
      disableVerificationCleanup: true,
    });
    const generated = generatedInput.parse(
      await scoped.api.deviceCode({ body: { client_id: clientId } }),
    );
    const saved = await findUserCode(tx, generated.user_code, clientId);
    if (
      saved.deviceCode !== generated.device_code ||
      saved.status !== 'pending' ||
      saved.userId !== null
    )
      throw new Error('扫码请求未正确保存。');
    const expected = new URL('folinel://login/qr');
    expected.searchParams.set('user_code', generated.user_code);
    if (generated.verification_uri_complete !== expected.toString())
      throw new Error('扫码验证地址异常。');
    const verificationUri =
      clientId === extensionClientId
        ? new URL('https://whispera.ink/extension-authorize')
        : expected;
    verificationUri.searchParams.set('user_code', generated.user_code);
    return {
      data: {
        deviceCode: generated.device_code,
        userCode: generated.user_code,
        verificationUri: verificationUri.toString(),
        expiresAt: saved.expiresAt.toISOString(),
        expiresIn: generated.expires_in,
        interval: generated.interval,
      },
    };
  });
}

export async function reviewQrLogin(
  input: { authorization: string; userCode: string },
  database: Database = db,
  clientId: LoginClientId = desktopClientId,
) {
  const code = parseCode(input.userCode, userCodeInput);
  return database.transaction(async (tx) => {
    const { current, scoped } = await requireQrActor(tx, input.authorization);
    await consumeQrLimit(qrReviewLimiter, current.user.id);
    const row = await findUserCode(tx, code, clientId);
    if (row.userId && row.userId !== current.user.id)
      throw new QrLoginError('QR_LOGIN_CLAIMED');
    await scoped.api.deviceVerify({
      query: { user_code: code },
      headers: new Headers({ authorization: input.authorization }),
    });
    const saved = await findUserCode(tx, code, clientId);
    if (saved.userId !== current.user.id)
      throw new Error('扫码请求账号绑定失败。');
    await requireQrActor(tx, input.authorization);
    assertUsable(saved, clientId);
    return {
      data: {
        userCode: code,
        clientName:
          clientId === extensionClientId
            ? 'Lateron 浏览器扩展'
            : 'Folinel 桌面端',
        status: saved.status,
        expiresAt: saved.expiresAt.toISOString(),
      },
    };
  });
}

export async function decideQrLogin(
  input: { authorization: string; userCode: string; approve: boolean },
  database: Database = db,
  clientId: LoginClientId = desktopClientId,
) {
  const code = parseCode(input.userCode, userCodeInput);
  return database.transaction(async (tx) => {
    const { current, scoped } = await requireQrActor(tx, input.authorization);
    await consumeQrLimit(qrReviewLimiter, current.user.id);
    const row = await findUserCode(tx, code, clientId);
    if (row.userId && row.userId !== current.user.id)
      throw new QrLoginError('QR_LOGIN_CLAIMED');
    if (row.userId !== current.user.id || row.status !== 'pending')
      throw new QrLoginError('QR_LOGIN_PROCESSED');
    const params = {
      body: { userCode: code },
      headers: new Headers({ authorization: input.authorization }),
    };
    if (input.approve) await scoped.api.deviceApprove(params);
    else await scoped.api.deviceDeny(params);
    const status = input.approve ? ('approved' as const) : ('denied' as const);
    const [saved] = await tx
      .update(deviceCode)
      .set({ approvalSessionId: current.session.id })
      .where(eq(deviceCode.id, row.id))
      .returning();
    if (
      !saved ||
      saved.status !== status ||
      saved.userId !== current.user.id ||
      saved.approvalSessionId !== current.session.id
    )
      throw new Error('扫码确认未正确保存。');
    await writeQrAudit(
      tx,
      current.user.id,
      row.id,
      clientId === extensionClientId
        ? input.approve
          ? 'session.extension_approved'
          : 'session.extension_denied'
        : input.approve
          ? 'session.qr_approved'
          : 'session.qr_denied',
    );
    await requireQrActor(tx, input.authorization);
    assertUsable(saved, clientId);
    return { data: { status } };
  });
}

type PollResult = {
  data:
    | { status: 'pending'; interval: 5 }
    | { status: 'authorized'; token: string; expiresIn: number };
};
export async function pollQrLogin(
  input: { deviceCode: string },
  database: Database = db,
  clientId: LoginClientId = desktopClientId,
): Promise<PollResult> {
  const code = parseCode(input.deviceCode, deviceCodeInput);
  await consumeQrLimit(qrPollingLimiter, 'poll');
  const outcome = await database.transaction(
    async (tx): Promise<PollResult | { failure: QrLoginError }> => {
      const [row] = await tx
        .select()
        .from(deviceCode)
        .where(eq(deviceCode.deviceCode, code));
      if (!row || row.clientId !== clientId)
        throw new QrLoginError('QR_LOGIN_INVALID');
      if (row.expiresAt.getTime() <= Date.now()) {
        await tx.delete(deviceCode).where(eq(deviceCode.id, row.id));
        return { failure: new QrLoginError('QR_LOGIN_EXPIRED') };
      }
      if (row.status === 'approved') {
        try {
          await requireQrApproval(tx, row.approvalSessionId, row.userId);
        } catch (error) {
          if (!qrKnownError(error)) throw error;
          await tx.delete(deviceCode).where(eq(deviceCode.id, row.id));
          return { failure: new QrLoginError('QR_LOGIN_APPROVAL_INVALID') };
        }
      }
      const scoped = createTransactionAuth(tx, {
        readOnlySession: true,
        disableVerificationCleanup: true,
      });
      let issued: z.infer<typeof tokenInput>;
      try {
        issued = tokenInput.parse(
          await scoped.api.deviceToken({
            body: {
              device_code: code,
              client_id: clientId,
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            },
          }),
        );
      } catch (error) {
        // 等待／拒绝等预期结果需提交官方轮询时间或消费；会话创建失败必须向外抛出以回滚。
        if (!(error instanceof APIError)) throw error;
        const reason = error.body?.error;
        if (reason === 'authorization_pending')
          return { data: { status: 'pending', interval: 5 } };
        if (reason === 'slow_down')
          return {
            failure: new QrLoginError(
              'RATE_LIMITED',
              Math.max(
                1,
                Math.ceil(
                  ((row.lastPolledAt?.getTime() ?? Date.now()) +
                    5000 -
                    Date.now()) /
                    1000,
                ),
              ),
            ),
          };
        if (reason === 'access_denied')
          return { failure: new QrLoginError('QR_LOGIN_DENIED') };
        if (reason === 'expired_token')
          return { failure: new QrLoginError('QR_LOGIN_EXPIRED') };
        if (reason === 'invalid_grant')
          return { failure: new QrLoginError('QR_LOGIN_INVALID') };
        throw error;
      }
      const desktop = await scoped.api.getSession({
        headers: new Headers({
          authorization: `Bearer ${issued.access_token}`,
        }),
        query: { disableCookieCache: true, disableRefresh: true },
      });
      if (!desktop || desktop.user.id !== row.userId)
        throw new Error('扫码登录会话保存失败。');
      await writeQrAudit(
        tx,
        desktop.user.id,
        row.id,
        clientId === extensionClientId
          ? 'session.extension_logged_in'
          : 'session.qr_logged_in',
      );
      const phone = await requireQrApproval(
        tx,
        row.approvalSessionId,
        row.userId,
      );
      if (
        row.expiresAt.getTime() <= Date.now() ||
        phone.session.expiresAt.getTime() <= Date.now()
      )
        throw new QrLoginError('QR_LOGIN_APPROVAL_INVALID');
      return {
        data: {
          status: 'authorized',
          token: issued.access_token,
          expiresIn: issued.expires_in,
        },
      };
    },
  );
  if ('failure' in outcome) throw outcome.failure;
  return outcome;
}
