import { createHash } from 'node:crypto';

export const SYNC_NOTIFICATION_CHANNEL = 'folinel_sync_notifications';
// 仅是固定长度的总线分组键，不是凭据、用户身份验证或上传证明。
export function syncNotificationSignalKey(userId: string) {
  return createHash('sha256')
    .update('folinel-sync-notifications\0')
    .update(userId)
    .digest('hex');
}
