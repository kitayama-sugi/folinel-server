import { eq } from 'drizzle-orm';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import type { ManagementInput } from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import { aiProvider, aiSettings, auditEvent } from '../../db/sqlite/schema';
import { providerKeys } from '../../libs/provider-keys';
import { consumeMembershipLimit } from '../memberships/access';
import { authorize } from './access';
import { canonicalUrl, type ProviderDraft, ProviderError } from './model';
import { probeStream } from './upstream';

export const keys = providerKeys(
  'ai-provider-v1',
  () => new ProviderError('AI_NOT_CONFIGURED'),
);
const testLimit = new RateLimiterMemory({
  keyPrefix: 'ai-provider-test',
  points: 20,
  duration: 60,
});

export function manageProviders(actor: ManagementInput, draft?: ProviderDraft) {
  return db.transaction(async (tx) => {
    await authorize(tx, actor, draft ? 'publish' : 'read');
    const [stored] = await tx.select().from(aiSettings);
    let revision = stored?.revision ?? 0;
    const limits = {
      inputRate:
        draft?.inputRate === undefined
          ? (stored?.inputRate ?? null)
          : draft.inputRate,
      outputRate:
        draft?.outputRate === undefined
          ? (stored?.outputRate ?? null)
          : draft.outputRate,
      maxInput: draft?.maxInput ?? stored?.maxInput ?? 50000,
      maxOutput: draft?.maxOutput ?? stored?.maxOutput ?? 8000,
      concurrency: draft?.concurrency ?? stored?.concurrency ?? 2,
    };
    if (draft) {
      if (draft.revision !== revision)
        throw new ProviderError('AI_CONFIG_CONFLICT');
      const previous = await tx.select().from(aiProvider);
      const rows = draft.providers.map(({ apiKey, ...provider }) => {
        const item = {
          ...provider,
          id: provider.id.toLowerCase(),
          baseUrl: canonicalUrl(provider.baseUrl),
        };
        const old = previous.find(
          (row) => row.id === item.id && row.baseUrl === item.baseUrl,
        );
        const encryptedApiKey = apiKey
          ? keys.seal(item, apiKey)
          : old?.encryptedApiKey;
        if (!encryptedApiKey) throw new ProviderError('AI_KEY_REQUIRED');
        const retain = old && !apiKey && old.model === item.model;
        return {
          ...item,
          encryptedApiKey,
          paused: retain ? old.paused : false,
          cooldownUntil: retain ? old.cooldownUntil : null,
        };
      });
      revision++;
      const settings = {
        revision,
        model: draft.model,
        enabled: draft.enabled,
        ...limits,
      };
      await tx.delete(aiProvider);
      if (rows.length) await tx.insert(aiProvider).values(rows);
      await tx
        .insert(aiSettings)
        .values({ id: 1, ...settings })
        .onConflictDoUpdate({ target: aiSettings.id, set: settings });
      await tx.insert(auditEvent).values({
        actorUserId: actor.actorUserId,
        eventType: 'ai_provider.updated',
        target: `revision:${revision}`,
      });
    }
    const providers = await tx
      .select({
        id: aiProvider.id,
        name: aiProvider.name,
        baseUrl: aiProvider.baseUrl,
        model: aiProvider.model,
        enabled: aiProvider.enabled,
        priority: aiProvider.priority,
        timeoutMs: aiProvider.timeoutMs,
        paused: aiProvider.paused,
        cooldownUntil: aiProvider.cooldownUntil,
      })
      .from(aiProvider)
      .orderBy(aiProvider.priority);
    return {
      ...limits,
      revision,
      enabled: draft?.enabled ?? stored?.enabled ?? false,
      model: draft?.model ?? stored?.model ?? null,
      providers: providers.map((p) => ({
        ...p,
        cooldownUntil: p.cooldownUntil?.toISOString() ?? null,
        apiKeyConfigured: true,
      })),
    };
  });
}

// 旧请求不能将刚更新的站点暂停，短暂故障也不能解除密钥异常造成的暂停。
export async function updateHealth(
  id: string,
  revision: number,
  state: 'pause' | 'cooldown' | 'restore',
) {
  await db.transaction(async (tx) => {
    const [settings] = await tx.select().from(aiSettings);
    if (settings?.revision !== revision) return;
    await tx
      .update(aiProvider)
      .set(
        state === 'cooldown'
          ? { cooldownUntil: new Date(Date.now() + 60000) }
          : { paused: state === 'pause', cooldownUntil: null },
      )
      .where(eq(aiProvider.id, id));
  });
}

export async function testProvider(
  actor: ManagementInput,
  id: string,
  signal: AbortSignal,
) {
  const { provider, revision } = await db.transaction(async (tx) => {
    await authorize(tx, actor, 'test');
    const [row] = await tx
      .select()
      .from(aiProvider)
      .where(eq(aiProvider.id, id.toLowerCase()));
    if (!row) throw new ProviderError('AI_PROVIDER_MISSING');
    await consumeMembershipLimit(testLimit, actor.actorUserId);
    await tx.insert(auditEvent).values({
      actorUserId: actor.actorUserId,
      eventType: 'ai_provider.test_requested',
      target: row.id,
    });
    const [settings] = await tx.select().from(aiSettings);
    return { provider: row, revision: settings?.revision ?? 0 };
  });
  // 上游等待不占用账号库事务队列。
  let key: string;
  try {
    key = keys.open(provider);
  } catch {
    throw new ProviderError('AI_NOT_CONFIGURED');
  }
  const result = await probeStream(provider, key, signal);
  await updateHealth(provider.id, revision, 'restore');
  return result;
}
