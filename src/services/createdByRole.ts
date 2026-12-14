import { db } from '../config/firebase';
import { withTimeoutAndRetry } from '../utils/firestoreTimeout';

export type CreatedByRole = 'admin' | 'user';

/**
 * Add `createdByRole` (role of the createdBy user doc; a missing doc counts as 'user') so the admin
 * UI can tell "waiting for the host" (an admin still owns the import) from "host took over".
 * One batched read for the distinct submitters; never mutates the input (it may be cached).
 */
export async function withCreatedByRole<T extends { createdBy?: string }>(
  events: T[]
): Promise<Array<T & { createdByRole: CreatedByRole }>> {
  const uids = [...new Set(events.map(e => e.createdBy).filter((uid): uid is string => !!uid))];
  const roles = new Map<string, CreatedByRole>();

  if (uids.length > 0 && db) {
    const users = db.collection('users');
    const snapshots = await withTimeoutAndRetry(() =>
      db!.getAll(...uids.map(uid => users.doc(uid)))
    );
    for (const snap of snapshots) {
      roles.set(snap.id, snap.exists && snap.data()?.role === 'admin' ? 'admin' : 'user');
    }
  }

  return events.map(e => ({
    ...e,
    createdByRole: (e.createdBy && roles.get(e.createdBy)) || 'user',
  }));
}
