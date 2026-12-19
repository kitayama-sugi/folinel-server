import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  type ManagementInput,
  requireAdminSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { db } from '../../db/sqlite/runtime';
import { auditEvent, siteSettings } from '../../db/sqlite/schema';
import { type SiteSettings, settingsModel } from './model';

export async function readSettings(
  tx: SqliteTransaction,
): Promise<SiteSettings> {
  const [row] = await tx
    .select({
      revision: siteSettings.revision,
      releases: siteSettings.releases,
      pricing: siteSettings.pricing,
    })
    .from(siteSettings)
    .limit(1);
  return row
    ? settingsModel.parse(row)
    : {
        revision: 0,
        releases: {
          version: null,
          publishedAt: null,
          releaseNotesUrl: null,
          artifacts: {},
        },
        pricing: {},
      };
}

export async function manageSettings(
  actor: ManagementInput,
  draft?: SiteSettings,
) {
  try {
    return await db.transaction(async (tx) => {
      const scoped = createTransactionAuth(tx, {
        readOnlySession: true,
        disableVerificationCleanup: true,
      });
      const current = await requireAdminSession(scoped, actor, {
        siteSettings: [draft ? 'publish' : 'read'],
      });
      if (current.user.role !== 'super_admin')
        throw new AccessRejected('forbidden');

      const stored = await readSettings(tx);
      if (!draft) return { data: stored };
      if (draft.revision !== stored.revision) return 'conflict' as const;
      const data = { ...draft, revision: stored.revision + 1 };
      await tx
        .insert(siteSettings)
        .values({ id: 1, ...data })
        .onConflictDoUpdate({ target: siteSettings.id, set: data });
      await tx.insert(auditEvent).values({
        actorUserId: current.user.id,
        eventType: 'site_settings.updated',
        target: `revision:${data.revision}`,
      });
      return { data };
    });
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }
}
