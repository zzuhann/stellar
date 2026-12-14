/**
 * STELLAR - Backfill: coffeeEvents.source
 *
 * Why:
 *   Events now carry source (import / submission). Older events lack it; this script infers it
 *   from whether the creator is an admin today: admin -> import, anyone else (including a
 *   createdBy with no user doc) -> submission. Docs that already have source are skipped.
 *   Spec: specs/features/event-source/design-backend.md
 *
 * Usage:
 *   1. .env must set FIREBASE_PROJECT_ID / FIREBASE_PRIVATE_KEY / FIREBASE_CLIENT_EMAIL
 *   2. Dry-run first (default, writes nothing):
 *        npx tsx src/scripts/backfill-event-source.ts
 *   3. After checking the pending import / submission counts, write with --commit:
 *        npx tsx src/scripts/backfill-event-source.ts --commit
 *
 * Notes:
 *   - Writes production data; dry-run unless --commit is passed
 *   - Only update({ source }), never updatedAt; one transaction per doc that re-reads and skips
 *     docs that gained a source meanwhile
 *   - Idempotent: a second dry-run should report 0 writes
 *   - Bypasses the API, so Cloud Run in-memory caches stay stale; redeploy Cloud Run after to clear each instance's cache
 */

import dotenv from 'dotenv';
dotenv.config();

import { Firestore } from 'firebase-admin/firestore';
import { db, hasFirebaseConfig } from '../config/firebase';
import { EventSource } from '../models/types';

export interface BackfillEventDoc {
  id: string;
  source?: unknown;
  createdBy?: string;
  status?: string;
}

export interface BackfillStats {
  total: number;
  skippedHasSource: number;
  toWrite: number;
  import: number;
  submission: number;
  pendingImport: number;
  pendingSubmission: number;
  orphanCount: number;
  orphanIds: string[];
}

export interface BackfillPlan {
  toWrite: Array<{ id: string; source: EventSource }>;
  stats: BackfillStats;
}

const ORPHAN_SAMPLE_SIZE = 10;

/** Pure decision logic: no Firestore access, so dry-run and tests can share it. */
export function planEventSourceBackfill(
  docs: BackfillEventDoc[],
  adminIds: Set<string>,
  existingUserIds: Set<string>
): BackfillPlan {
  const stats: BackfillStats = {
    total: docs.length,
    skippedHasSource: 0,
    toWrite: 0,
    import: 0,
    submission: 0,
    pendingImport: 0,
    pendingSubmission: 0,
    orphanCount: 0,
    orphanIds: [],
  };
  const toWrite: BackfillPlan['toWrite'] = [];

  for (const doc of docs) {
    if (doc.source !== undefined) {
      stats.skippedHasSource++;
      continue;
    }

    const isAdmin = !!doc.createdBy && adminIds.has(doc.createdBy);
    // An admin always has a user doc, so only non-admins can be orphans.
    const isOrphan = !isAdmin && !(doc.createdBy && existingUserIds.has(doc.createdBy));
    const source: EventSource = isAdmin ? 'import' : 'submission';

    if (isOrphan) {
      stats.orphanCount++;
      if (stats.orphanIds.length < ORPHAN_SAMPLE_SIZE) stats.orphanIds.push(doc.id);
    }

    toWrite.push({ id: doc.id, source });
    stats.toWrite++;
    stats[source]++;
    if (doc.status === 'pending') {
      if (source === 'import') stats.pendingImport++;
      else stats.pendingSubmission++;
    }
  }

  return { toWrite, stats };
}

/** Writes each item in its own transaction; re-reads inside to avoid clobbering a fresh source. */
export async function applyEventSourceBackfill(
  firestore: Firestore,
  toWrite: BackfillPlan['toWrite']
): Promise<{ written: number; skippedRace: number }> {
  let written = 0;
  let skippedRace = 0;

  for (const item of toWrite) {
    const ref = firestore.collection('coffeeEvents').doc(item.id);
    const didWrite = await firestore.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data()?.source !== undefined) return false;
      tx.update(ref, { source: item.source });
      return true;
    });
    if (didWrite) written++;
    else skippedRace++;
  }

  return { written, skippedRace };
}

export async function runEventSourceBackfill(
  firestore: Firestore,
  options: { isCommit: boolean }
): Promise<BackfillPlan & { written: number; skippedRace: number }> {
  const adminSnap = await firestore.collection('users').where('role', '==', 'admin').get();
  const adminIds = new Set(adminSnap.docs.map(d => d.id));

  const eventsSnap = await firestore
    .collection('coffeeEvents')
    .select('source', 'createdBy', 'status')
    .get();
  const docs: BackfillEventDoc[] = eventsSnap.docs.map(d => {
    const data = d.data();
    return { id: d.id, source: data.source, createdBy: data.createdBy, status: data.status };
  });

  // Only look up non-admin creators of docs that actually need a source.
  const lookupIds = [
    ...new Set(
      docs
        .filter(d => d.source === undefined && d.createdBy && !adminIds.has(d.createdBy))
        .map(d => d.createdBy as string)
    ),
  ];
  const existingUserIds = new Set<string>();
  if (lookupIds.length > 0) {
    const userDocs = await firestore.getAll(
      ...lookupIds.map(id => firestore.collection('users').doc(id))
    );
    for (const u of userDocs) if (u.exists) existingUserIds.add(u.id);
  }

  const plan = planEventSourceBackfill(docs, adminIds, existingUserIds);
  if (!options.isCommit) return { ...plan, written: 0, skippedRace: 0 };

  const result = await applyEventSourceBackfill(firestore, plan.toWrite);
  return { ...plan, ...result };
}

function printReport(
  report: BackfillPlan & { written: number; skippedRace: number },
  isCommit: boolean
): void {
  const { stats } = report;
  console.log('\n=== 統計 ===');
  console.log(`總筆數：${stats.total}`);
  console.log(`略過（已有 source）：${stats.skippedHasSource}`);
  console.log(`${isCommit ? '將寫入（計畫）' : '將寫入'}：${stats.toWrite}`);
  console.log(`  → import：${stats.import}`);
  console.log(`  → submission：${stats.submission}`);
  console.log(`pending 的 import：${stats.pendingImport}`);
  console.log(`pending 的 submission：${stats.pendingSubmission}`);
  console.log(`createdBy 對不到 user（歸 submission）：${stats.orphanCount}`);
  if (stats.orphanIds.length > 0) {
    console.log(`  前 ${stats.orphanIds.length} 個 id：${stats.orphanIds.join(', ')}`);
  }
  if (isCommit) {
    console.log(`實際寫入：${report.written}`);
    console.log(`交易內發現已有 source 而跳過：${report.skippedRace}`);
  } else {
    console.log('\n這是 dry-run，尚未寫入。確認後加上 --commit 執行：');
    console.log('  npx tsx src/scripts/backfill-event-source.ts --commit');
  }
}

async function main(): Promise<void> {
  if (!hasFirebaseConfig || !db) {
    console.error('缺少 Firebase 環境變數，請確認 .env 設定');
    process.exit(1);
  }

  const isCommit = process.argv.includes('--commit');
  console.log(`模式：${isCommit ? '⚠️  COMMIT（會寫入）' : 'DRY RUN（不會寫入）'}`);

  const report = await runEventSourceBackfill(db, { isCommit });
  printReport(report, isCommit);
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('❌ 錯誤：', err);
      process.exit(1);
    });
}
