import { db } from '../db/index';
import { activities, notifications } from '../db/schema';
import { chunk } from '../lib/batch';

export async function logActivity(params: {
  projectId?: string;
  action: string;
  entityType?: string;
  entityId?: string;
  actorId: string;
  metadata?: Record<string, unknown>;
  notifyUserId?: string;
  notifyTitle?: string;
  notifyBody?: string;
  notifyLink?: string;
}): Promise<void> {
  await db.insert(activities).values({
    projectId: params.projectId,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    actorId: params.actorId,
    metadata: params.metadata,
  });

  if (params.notifyUserId && params.notifyTitle) {
    await notifyUsers([params.notifyUserId], {
      title: params.notifyTitle,
      body: params.notifyBody,
      link: params.notifyLink,
      type: params.action,
    });
  }
}

/**
 * Inserts one notification per user in a single statement; open browsers pick them up on their next poll.
 * With a `dedupeKey` the same event reaches each user once: a repeat with the same key is dropped.
 */
export async function notifyUsers(
  userIds: string[],
  notification: { title: string; body?: string; type?: string; link?: string; dedupeKey?: string; metadata?: Record<string, unknown> }
): Promise<void> {
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return;
  const rows = unique.map((userId) => ({ userId, ...notification }));
  if (notification.dedupeKey) await db.insert(notifications).values(rows).onConflictDoNothing();
  else await db.insert(notifications).values(rows);
}

type NotificationInput = Parameters<typeof notifyUsers>[1];

/**
 * notifyUsers for many notifications at once: a single INSERT (per thousand rows) instead of one per
 * notification. Rows with a dedupeKey skip duplicates exactly as notifyUsers does; rows without one are
 * inserted as-is.
 */
export async function notifyMany(items: Array<{ userIds: string[]; notification: NotificationInput }>): Promise<void> {
  const deduped: Array<typeof notifications.$inferInsert> = [];
  const plain: Array<typeof notifications.$inferInsert> = [];
  for (const { userIds, notification } of items) {
    for (const userId of new Set(userIds.filter(Boolean))) (notification.dedupeKey ? deduped : plain).push({ userId, ...notification });
  }
  for (const part of chunk(deduped)) await db.insert(notifications).values(part).onConflictDoNothing();
  for (const part of chunk(plain)) await db.insert(notifications).values(part);
}
