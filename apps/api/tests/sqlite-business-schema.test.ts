import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import * as schema from '../src/db/sqlite/schema';

let directory: string;
let database: Awaited<ReturnType<typeof openSqliteDatabase>>;
const now = Date.parse('2026-12-01T00:00:00.000Z');
const migrationsFolder = fileURLToPath(
  new URL('../drizzle-sqlite/', import.meta.url),
);
const uuid = '11111111-1111-1111-1111-111111111111';
const otherUuid = '22222222-2222-2222-2222-222222222222';
type Values = Record<string, string | number | null>;
async function insert(table: string, values: Values) {
  const entries = Object.entries(values);
  // 表名和字段名仅来自测试常量，数据始终参数化。
  return database.client.execute({
    sql: `insert into "${table}" (${entries.map(([key]) => `"${key}"`).join(',')}) values (${entries.map(() => '?').join(',')})`,
    args: entries.map(([, value]) => value),
  });
}
function device(values: Values = {}) {
  return insert('login_device', {
    id: uuid,
    user_id: 'one',
    credential_hash: 'a'.repeat(64),
    created_at: now,
    last_logged_in_at: now,
    ...values,
  });
}
function code(values: Values = {}) {
  return insert('redemption_code', {
    id: uuid,
    batch_id: otherUuid,
    code_hash: 'b'.repeat(64),
    code_suffix: 'AB12',
    plan: 'pro',
    duration_days: 30,
    created_at: now,
    created_by_user_id: 'one',
    ...values,
  });
}
function membership(values: Values = {}) {
  return insert('membership', {
    user_id: 'one',
    plan: 'pro',
    expires_at: now + 86400000,
    created_at: now,
    updated_at: now,
    ...values,
  });
}
function session(id: string, userId: string, deviceId: string | null) {
  return insert('session', {
    id,
    token: `test-${id}`,
    user_id: userId,
    device_id: deviceId,
    expires_at: now + 86400000,
    updated_at: now,
  });
}
function audit(values: Values = {}) {
  return insert('audit_event', {
    id: uuid,
    actor_user_id: 'one',
    event_type: 'test.success',
    target: 'one',
    created_at: '2026-12-01T00:00:00.123456Z',
    ...values,
  });
}
async function count(table: string) {
  return (await database.client.execute(`select count(*) as n from "${table}"`))
    .rows[0]?.n;
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-schema-test-'));
  const path = join(directory, 'business.sqlite');
  await initializeSqliteDatabase(path);
  database = await openSqliteDatabase(path);
  await database.db.insert(schema.user).values([
    { id: 'one', name: '测试一', email: 'one@example.test' },
    { id: 'two', name: '测试二', email: 'two@example.test' },
  ]);
});
afterEach(() => {
  database?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('SQLite 业务结构：域名、设备和会话归属', () => {
  it('只预置三条域名配置，业务表及同步通知表为空', async () => {
    expect(
      (
        await database.client.execute(
          'select domain from blocked_email_domain order by domain',
        )
      ).rows.map((row) => row.domain),
    ).toEqual(['hotmail.com', 'live.com', 'outlook.com']);
    for (const table of [
      'login_device',
      'membership',
      'redemption_code',
      'membership_point_grant',
      'audit_event',
    ])
      expect(await count(table)).toBe(0);
    expect(
      (await database.client.execute('select * from sync_notification_state'))
        .rows,
    ).toEqual([]);
    await expect(
      insert('blocked_email_domain', { domain: null }),
    ).rejects.toThrow();
    await expect(
      insert('blocked_email_domain', { domain: 'outlook.com' }),
    ).rejects.toThrow();
  });
  it('重复迁移保留开发者增删的域名配置', async () => {
    await database.client.execute(
      "delete from blocked_email_domain where domain='outlook.com'",
    );
    await insert('blocked_email_domain', { domain: 'example.test' });
    await migrate(database.db, { migrationsFolder });
    expect(
      (
        await database.client.execute(
          'select domain from blocked_email_domain order by domain',
        )
      ).rows.map((row) => row.domain),
    ).toEqual(['example.test', 'hotmail.com', 'live.com']);
    expect(
      (await database.client.execute('pragma foreign_keys')).rows[0]?.[0],
    ).toBe(1);
  });
  it('禁止绑定他人或未知设备，允许同设备多会话及空设备过渡', async () => {
    await device();
    await expect(session('wrong-owner', 'two', uuid)).rejects.toThrow();
    await expect(session('unknown-device', 'one', otherUuid)).rejects.toThrow();
    await session('valid-one', 'one', uuid);
    await session('valid-two', 'one', uuid);
    await session('unbound', 'two', null);
    expect(await count('session')).toBe(3);
  });
  it('删除设备仅级联目标设备会话，删除用户级联其设备和认证记录', async () => {
    await device();
    await device({
      id: otherUuid,
      user_id: 'two',
      credential_hash: 'b'.repeat(64),
    });
    await session('target', 'one', uuid);
    await session('remaining', 'two', otherUuid);
    await session('unbound', 'one', null);
    await database.client.execute({
      sql: 'delete from login_device where id=?',
      args: [uuid],
    });
    expect(
      (await database.db.select().from(schema.session))
        .map((row) => row.id)
        .sort(),
    ).toEqual(['remaining', 'unbound']);
    await database.db.delete(schema.user).where(eq(schema.user.id, 'two'));
    expect(await count('login_device')).toBe(0);
    expect(
      (await database.db.select().from(schema.session)).map((row) => row.id),
    ).toEqual(['unbound']);
  });
  it.each([
    ['非法 UUID', { id: 'invalid' }],
    ['大写 UUID', { id: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA' }],
    ['空主键', { id: null }],
    ['UUID 尾随零字符', { id: `${uuid}\0` }],
    ['UUID 内嵌零字符', { id: `${uuid.slice(0, -1)}\0` }],
    ['UUID 多余分隔符', { id: `-${uuid.slice(1)}` }],
    ['短哈希', { credential_hash: 'a'.repeat(63) }],
    ['大写哈希', { credential_hash: 'A'.repeat(64) }],
    ['非十六进制哈希', { credential_hash: 'g'.repeat(64) }],
    ['哈希内嵌零字符', { credential_hash: `${'a'.repeat(63)}\0` }],
    ['哈希尾随零字符', { credential_hash: `${'a'.repeat(64)}\0` }],
    ['小数时间', { created_at: now + 0.5 }],
    ['文本时间', { created_at: 'yesterday' }],
    [
      '超范围时间',
      { created_at: 8640000000000001, last_logged_in_at: 8640000000000001 },
    ],
    ['倒退时间', { last_logged_in_at: now - 1 }],
    ['不存在用户', { user_id: 'missing' }],
  ] satisfies [string, Values][])('设备拒绝%s', async (_label, values) => {
    await expect(device(values)).rejects.toThrow();
  });
  it('设备秘密哈希唯一且直接更新也不能绕过约束', async () => {
    await device();
    await expect(device({ id: otherUuid, user_id: 'two' })).rejects.toThrow();
    await expect(
      database.client.execute('update login_device set last_logged_in_at=0'),
    ).rejects.toThrow();
    await session('bound', 'one', uuid);
    await expect(
      database.client.execute("update login_device set user_id='two'"),
    ).rejects.toThrow();
  });
});

describe('SQLite 业务结构：会员、兑换码与一次赠点', () => {
  it('三个方案独立共存，重复方案拒绝，会员阻止删除用户', async () => {
    await membership();
    await membership({ plan: 'max' });
    await membership({ plan: 'lifetime', expires_at: null });
    expect(await count('membership')).toBe(3);
    await expect(membership()).rejects.toThrow();
    await expect(
      database.db.delete(schema.user).where(eq(schema.user.id, 'one')),
    ).rejects.toThrow();
  });
  it.each([
    ['未知方案', { plan: 'premium' }],
    ['限时方案无到期', { expires_at: null }],
    ['永久方案有到期', { plan: 'lifetime' }],
    ['小数到期', { expires_at: now + 0.5 }],
    ['文本到期', { expires_at: 'infinity' }],
    ['倒退更新时间', { updated_at: now - 1 }],
    ['非整数更新时间', { updated_at: now + 0.5 }],
    ['未知用户', { user_id: 'missing' }],
  ] satisfies [string, Values][])('会员拒绝%s', async (_label, values) => {
    await expect(membership(values)).rejects.toThrow();
  });
  it.each([
    ['缺少天数', { duration_days: null }],
    ['零天', { duration_days: 0 }],
    ['天数过大', { duration_days: 3651 }],
    ['小数天数', { duration_days: 1.5 }],
    ['限时码带点数', { gift_points: 1 }],
    ['永久码带天数', { plan: 'lifetime', gift_points: 1 }],
    ['永久码无点数', { plan: 'lifetime', duration_days: null }],
    ['永久码零点数', { plan: 'lifetime', duration_days: null, gift_points: 0 }],
    [
      '永久码点数超限',
      { plan: 'lifetime', duration_days: null, gift_points: 1000001 },
    ],
    [
      '永久码小数点数',
      { plan: 'lifetime', duration_days: null, gift_points: 1.5 },
    ],
    ['未知方案', { plan: 'unknown' }],
    ['非法批次', { batch_id: 'batch' }],
    ['空主键', { id: null }],
    ['非法哈希', { code_hash: 'A'.repeat(64) }],
    ['哈希内嵌零字符', { code_hash: `${'a'.repeat(63)}\0` }],
    ['尾号内嵌零字符', { code_suffix: 'AB1\0' }],
    ['非法尾号', { code_suffix: 'ab12' }],
    ['尾号带零字符', { code_suffix: 'AB12\0' }],
    ['不存在创建者', { created_by_user_id: 'missing' }],
    ['非法失效时间', { expires_at: 'infinity' }],
    ['非整数失效时间', { expires_at: now + 0.5 }],
    ['缺少停用者和原因', { disabled_at: now }],
    ['孤立停用者', { disabled_by_user_id: 'one' }],
    ['孤立原因', { disable_reason: '测试' }],
    [
      '原因内嵌零字符',
      {
        disabled_at: now,
        disabled_by_user_id: 'one',
        disable_reason: '停用\0',
      },
    ],
    [
      '空白原因',
      { disabled_at: now, disabled_by_user_id: 'one', disable_reason: '  ' },
    ],
    [
      '过长原因',
      {
        disabled_at: now,
        disabled_by_user_id: 'one',
        disable_reason: '停'.repeat(501),
      },
    ],
    [
      '倒退停用时间',
      {
        disabled_at: now - 1,
        disabled_by_user_id: 'one',
        disable_reason: '停用',
      },
    ],
    ['缺少核销者', { redeemed_at: now, redeemed_expires_at: now + 1 }],
    ['孤立核销者', { redeemed_by_user_id: 'one' }],
    ['孤立核销到期', { redeemed_expires_at: now + 1 }],
    ['缺少核销到期', { redeemed_at: now, redeemed_by_user_id: 'one' }],
    [
      '倒退核销时间',
      {
        redeemed_at: now - 1,
        redeemed_by_user_id: 'one',
        redeemed_expires_at: now + 1,
      },
    ],
    [
      '非法核销到期',
      {
        redeemed_at: now,
        redeemed_by_user_id: 'one',
        redeemed_expires_at: 'infinity',
      },
    ],
    [
      '核销与停用并存',
      {
        disabled_at: now,
        disabled_by_user_id: 'one',
        disable_reason: '停用',
        redeemed_at: now,
        redeemed_by_user_id: 'two',
        redeemed_expires_at: now + 1,
      },
    ],
    [
      '永久码核销有到期',
      {
        plan: 'lifetime',
        duration_days: null,
        gift_points: 1,
        redeemed_at: now,
        redeemed_by_user_id: 'one',
        redeemed_expires_at: now + 1,
      },
    ],
  ] satisfies [string, Values][])('兑换码拒绝%s', async (_label, values) => {
    await expect(code(values)).rejects.toThrow();
  });
  it('有效码、停用码、三方案核销和权益边界均可保存，哈希唯一', async () => {
    const cases: Values[] = [
      { duration_days: 1 },
      { plan: 'max', duration_days: 3650 },
      { plan: 'lifetime', duration_days: null, gift_points: 1000000 },
      {
        disabled_at: now,
        disabled_by_user_id: 'two',
        disable_reason: ' 正常停用 ',
      },
      {
        redeemed_at: now,
        redeemed_by_user_id: 'two',
        redeemed_expires_at: now + 86400000,
      },
      {
        plan: 'max',
        redeemed_at: now,
        redeemed_by_user_id: 'two',
        redeemed_expires_at: now + 86400000,
      },
      {
        plan: 'lifetime',
        duration_days: null,
        gift_points: 1,
        redeemed_at: now,
        redeemed_by_user_id: 'two',
      },
    ];
    for (const [index, values] of cases.entries())
      await code({
        id: randomUUID(),
        code_hash: String(index).repeat(64),
        ...values,
      });
    expect(await count('redemption_code')).toBe(cases.length);
    await expect(code({ code_hash: '0'.repeat(64) })).rejects.toThrow();
    await expect(
      database.db.delete(schema.user).where(eq(schema.user.id, 'one')),
    ).rejects.toThrow();
    await expect(
      database.db.delete(schema.user).where(eq(schema.user.id, 'two')),
    ).rejects.toThrow();
    await expect(
      database.client.execute(
        "update redemption_code set duration_days=null where plan='pro'",
      ),
    ).rejects.toThrow();
  });
  it('一次赠点限制用户和来源唯一、点数范围、整数及外键删除', async () => {
    await code({ plan: 'lifetime', duration_days: null, gift_points: 10 });
    await code({
      id: otherUuid,
      code_hash: 'c'.repeat(64),
      plan: 'lifetime',
      duration_days: null,
      gift_points: 1,
    });
    for (const points of [0, -1, 1000001, 1.5, 'many'])
      await expect(
        insert('membership_point_grant', {
          id: randomUUID(),
          user_id: 'one',
          code_id: uuid,
          points,
        }),
      ).rejects.toThrow();
    await expect(
      insert('membership_point_grant', {
        id: randomUUID(),
        user_id: 'missing',
        code_id: uuid,
        points: 1,
      }),
    ).rejects.toThrow();
    await expect(
      insert('membership_point_grant', {
        id: randomUUID(),
        user_id: 'one',
        code_id: randomUUID(),
        points: 1,
      }),
    ).rejects.toThrow();
    await insert('membership_point_grant', {
      id: uuid,
      user_id: 'one',
      code_id: uuid,
      points: 1000000,
    });
    await expect(
      insert('membership_point_grant', {
        id: otherUuid,
        user_id: 'one',
        code_id: otherUuid,
        points: 1,
      }),
    ).rejects.toThrow();
    await expect(
      insert('membership_point_grant', {
        id: otherUuid,
        user_id: 'two',
        code_id: uuid,
        points: 1,
      }),
    ).rejects.toThrow();
    await expect(
      database.client.execute(
        'update membership_point_grant set created_at=1.5',
      ),
    ).rejects.toThrow();
    await expect(
      database.client.execute({
        sql: 'delete from redemption_code where id=?',
        args: [uuid],
      }),
    ).rejects.toThrow();
    await expect(
      database.db.delete(schema.user).where(eq(schema.user.id, 'one')),
    ).rejects.toThrow();
  });
  it('Drizzle 默认 UUID／时间映射正确，业务多表失败整笔回滚', async () => {
    const [createdDevice] = await database.db
      .insert(schema.loginDevice)
      .values({ userId: 'one', credentialHash: 'd'.repeat(64) })
      .returning();
    expect(createdDevice?.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(createdDevice?.createdAt).toBeInstanceOf(Date);
    expect(createdDevice?.lastLoggedInAt).toEqual(createdDevice?.createdAt);
    const redeem = async (fail: boolean) =>
      database.db.transaction(async (tx) => {
        const [createdCode] = await tx
          .insert(schema.redemptionCode)
          .values({
            batchId: otherUuid,
            codeHash: 'f'.repeat(64),
            codeSuffix: '123F',
            plan: 'lifetime',
            giftPoints: 10,
            createdByUserId: 'one',
          })
          .returning();
        if (!createdCode) throw new Error('缺少码');
        await tx
          .update(schema.redemptionCode)
          .set({ redeemedAt: new Date(), redeemedByUserId: 'two' })
          .where(eq(schema.redemptionCode.id, createdCode.id));
        await tx
          .insert(schema.membership)
          .values({ userId: 'two', plan: 'lifetime' });
        await tx
          .insert(schema.membershipPointGrant)
          .values({ userId: 'two', codeId: createdCode.id, points: 10 });
        await tx.insert(schema.auditEvent).values({
          actorUserId: 'two',
          eventType: 'test.redeemed',
          target: createdCode.id,
        });
        if (fail) throw new Error('模拟审计后失败');
      });
    await expect(redeem(true)).rejects.toThrow('模拟审计后失败');
    for (const table of [
      'redemption_code',
      'membership',
      'membership_point_grant',
      'audit_event',
    ])
      expect(await count(table)).toBe(0);
    await redeem(false);
    for (const table of [
      'redemption_code',
      'membership',
      'membership_point_grant',
      'audit_event',
    ])
      expect(await count(table)).toBe(1);
    const [event] = await database.db.select().from(schema.auditEvent);
    expect(event?.createdAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}000Z$/,
    );
    expect(event?.outcome).toBe('success');
  });
});

describe('SQLite 业务结构：审计精度及迁移保留', () => {
  it.each([
    '2026-12-01T00:00:00.123Z',
    '2026-12-01T00:00:00.123456+00:00',
    '2026-02-29T00:00:00.123456Z',
    '2026-04-31T00:00:00.123456Z',
    '2026-00-01T00:00:00.123456Z',
    '2026-13-01T00:00:00.123456Z',
    '2026-01-00T00:00:00.123456Z',
    '2026-01-32T00:00:00.123456Z',
    '0000-01-01T00:00:00.123456Z',
    '2026-12-01T24:00:00.123456Z',
    '2026-12-01T00:60:00.123456Z',
    '2026-12-01T00:00:60.123456Z',
    '2026-12-01T00:00:00.abcdefZ',
    '2026-12-01T00:00:00.123456Z\0',
  ])('审计拒绝非规范时间 %s', async (createdAt) => {
    await expect(audit({ created_at: createdAt })).rejects.toThrow();
  });
  it('六位小数无损往返、同一毫秒内排序与 UUID 二级排序正确', async () => {
    const dates = [
      '0001-01-01T00:00:00.000000Z',
      '2024-02-29T23:59:59.999999Z',
      '2026-12-01T00:00:00.123456Z',
      '2026-12-01T00:00:00.123457Z',
      '9999-12-31T23:59:59.999999Z',
    ];
    for (const createdAt of dates)
      await audit({ id: randomUUID(), created_at: createdAt });
    expect(
      (
        await database.client.execute(
          'select created_at from audit_event order by created_at',
        )
      ).rows.map((row) => row.created_at),
    ).toEqual(dates);
    await audit();
    await audit({ id: otherUuid });
    expect(
      (
        await database.client.execute({
          sql: 'select id from audit_event where id in (?,?) order by created_at desc,id desc',
          args: [uuid, otherUuid],
        })
      ).rows.map((row) => row.id),
    ).toEqual([otherUuid, uuid]);
    await expect(
      database.db.delete(schema.user).where(eq(schema.user.id, 'one')),
    ).rejects.toThrow();
    await expect(
      database.client.execute(
        "update audit_event set created_at='2026-02-29T00:00:00.000000Z'",
      ),
    ).rejects.toThrow();
  });
  it('审计、设备、会话与兑换码查询保留对应索引方向', async () => {
    const indexes: Record<string, [string, number][]> = {
      audit_event_created_id_idx: [
        ['created_at', 1],
        ['id', 1],
      ],
      audit_event_actor_created_id_idx: [
        ['actor_user_id', 0],
        ['created_at', 1],
        ['id', 1],
      ],
      audit_event_type_created_id_idx: [
        ['event_type', 0],
        ['created_at', 1],
        ['id', 1],
      ],
      login_device_user_login_idx: [
        ['user_id', 0],
        ['last_logged_in_at', 1],
        ['id', 0],
      ],
      session_user_device_expiry_idx: [
        ['user_id', 0],
        ['device_id', 0],
        ['expires_at', 0],
      ],
      redemption_code_created_idx: [
        ['created_at', 1],
        ['id', 0],
      ],
      redemption_code_batch_idx: [['batch_id', 0]],
    };
    for (const [name, expected] of Object.entries(indexes))
      expect(
        (await database.client.execute(`pragma index_xinfo('${name}')`)).rows
          .filter((row) => row.key === 1)
          .map((row) => [row.name, row.desc]),
      ).toEqual(expected);
  });
  it('官方迁移升级四表基线时保留账号／密码／会话／验证码并恢复外键', async () => {
    const baseline = join(directory, 'baseline');
    mkdirSync(join(baseline, 'meta'), { recursive: true });
    // 原始官方 journal 原样复制为测试夹具，不手改生成元数据。
    const journalPath = fileURLToPath(
      new URL(
        './fixtures/sqlite-auth-baseline-journal.json.fixture',
        import.meta.url,
      ),
    );
    copyFileSync(journalPath, join(baseline, 'meta/_journal.json'));
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries: { tag: string }[];
    };
    for (const entry of journal.entries)
      copyFileSync(
        join(migrationsFolder, `${entry.tag}.sql`),
        join(baseline, `${entry.tag}.sql`),
      );
    const { closeSync, openSync } = await import('node:fs');
    const oldPath = join(directory, 'previous.sqlite');
    closeSync(openSync(oldPath, 'wx', 0o600));
    const previous = await openSqliteDatabase(oldPath);
    try {
      await migrate(previous.db, { migrationsFolder: baseline });
      await previous.db.insert(schema.user).values({
        id: 'preserved',
        name: '原账号',
        email: 'preserved@example.test',
      });
      await previous.db.insert(schema.account).values({
        id: 'account',
        userId: 'preserved',
        accountId: 'preserved',
        providerId: 'credential',
        password: 'isolated-test-hash',
      });
      await previous.db.insert(schema.session).values({
        id: 'session',
        token: 'isolated-test-token',
        userId: 'preserved',
        expiresAt: new Date(now + 86400000),
      });
      await previous.db.insert(schema.verification).values({
        id: 'verification',
        identifier: 'isolated-test',
        value: 'isolated-test-otp-hash',
        expiresAt: new Date(now + 86400000),
      });
      const before = await Promise.all(
        ['user', 'account', 'session', 'verification'].map(
          async (table) =>
            (await previous.client.execute(`select * from "${table}"`)).rows,
        ),
      );
      await migrate(previous.db, { migrationsFolder });
      const after = await Promise.all(
        ['user', 'account', 'session', 'verification'].map(
          async (table) =>
            (await previous.client.execute(`select * from "${table}"`)).rows,
        ),
      );
      expect(after).toEqual(before);
      expect(
        (await previous.client.execute('pragma foreign_key_check')).rows,
      ).toEqual([]);
      expect(
        (await previous.client.execute('pragma foreign_keys')).rows[0]?.[0],
      ).toBe(1);
      await expect(
        previous.client.execute(
          "update session set device_id='11111111-1111-1111-1111-111111111111'",
        ),
      ).rejects.toThrow();
      const foreignKeys = (
        await previous.client.execute("pragma foreign_key_list('session')")
      ).rows;
      expect(
        foreignKeys
          .filter((row) => row.table === 'login_device')
          .map((row) => [row.from, row.to, row.on_delete]),
      ).toEqual([
        ['device_id', 'id', 'CASCADE'],
        ['user_id', 'user_id', 'CASCADE'],
      ]);
    } finally {
      previous.close();
    }
  });
});
