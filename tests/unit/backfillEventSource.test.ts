import { Firestore } from 'firebase-admin/firestore';
import {
  applyEventSourceBackfill,
  planEventSourceBackfill,
  runEventSourceBackfill,
} from '../../src/scripts/backfill-event-source';

jest.mock('../../src/config/firebase', () => ({ hasFirebaseConfig: false, db: null }));

describe('planEventSourceBackfill (TC-011)', () => {
  const admins = new Set(['A']);
  const users = new Set(['B']);

  it.each([
    ['admin creator -> import', { id: 'a', createdBy: 'A' }, 'import', false],
    ['non-admin creator -> submission', { id: 'b', createdBy: 'B' }, 'submission', false],
    [
      'creator without user doc -> submission, listed',
      { id: 'c', createdBy: 'Z' },
      'submission',
      true,
    ],
    ['missing createdBy -> submission, listed', { id: 'd' }, 'submission', true],
  ])('%s', (_label, doc, expected, orphan) => {
    const plan = planEventSourceBackfill([doc], admins, users);
    expect(plan.toWrite).toEqual([{ id: doc.id, source: expected }]);
    expect(plan.stats.orphanIds).toEqual(orphan ? [doc.id] : []);
  });

  it('skips docs that already have a source, even for admin creators', () => {
    const plan = planEventSourceBackfill(
      [{ id: 'e', source: 'submission', createdBy: 'A' }],
      admins,
      users
    );
    expect(plan.toWrite).toEqual([]);
    expect(plan.stats).toMatchObject({ total: 1, skippedHasSource: 1, toWrite: 0 });
  });

  it('counts per source and per pending status; second run writes nothing', () => {
    const docs = [
      { id: '1', createdBy: 'A', status: 'pending' },
      { id: '2', createdBy: 'B', status: 'pending' },
      { id: '3', createdBy: 'B', status: 'approved' },
      { id: '4', createdBy: 'A', status: 'approved', source: 'import' },
    ];
    const plan = planEventSourceBackfill(docs, admins, users);
    expect(plan.stats).toMatchObject({
      total: 4,
      skippedHasSource: 1,
      toWrite: 3,
      import: 1,
      submission: 2,
      pendingImport: 1,
      pendingSubmission: 1,
    });

    const after = docs.map(d => ({
      ...d,
      source: d.source ?? plan.toWrite.find(w => w.id === d.id)?.source,
    }));
    expect(planEventSourceBackfill(after, admins, users).stats.toWrite).toBe(0);
  });

  it('caps the orphan id sample but keeps the full count', () => {
    const docs = Array.from({ length: 15 }, (_, i) => ({ id: `o${i}`, createdBy: `gone${i}` }));
    const { stats } = planEventSourceBackfill(docs, admins, users);
    expect(stats.orphanCount).toBe(15);
    expect(stats.orphanIds).toHaveLength(10);
  });
});

type EventDoc = { id: string; data: Record<string, unknown> };

function makeFirestore(events: EventDoc[], adminIds: string[], userIds: string[]) {
  const update = jest.fn();
  const runTransaction = jest.fn();
  // Per-id data returned inside the transaction; tests override it to simulate a race.
  const liveData: Record<string, Record<string, unknown>> = Object.fromEntries(
    events.map(e => [e.id, e.data])
  );
  const refOf = (col: string, id: string) => ({ col, id });

  runTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      get: (ref: { id: string }) => Promise.resolve({ exists: true, data: () => liveData[ref.id] }),
      update,
    })
  );

  const firestore = {
    collection: (name: string) => {
      if (name === 'users') {
        return {
          where: () => ({
            get: () => Promise.resolve({ docs: adminIds.map(id => ({ id })) }),
          }),
          doc: (id: string) => refOf('users', id),
        };
      }
      return {
        select: () => ({
          get: () => Promise.resolve({ docs: events.map(e => ({ id: e.id, data: () => e.data })) }),
        }),
        doc: (id: string) => refOf('coffeeEvents', id),
      };
    },
    getAll: (...refs: Array<{ id: string }>) =>
      Promise.resolve(refs.map(r => ({ id: r.id, exists: userIds.includes(r.id) }))),
    runTransaction,
  };
  return { firestore: firestore as unknown as Firestore, update, runTransaction, liveData };
}

describe('runEventSourceBackfill', () => {
  const events: EventDoc[] = [
    { id: 'e1', data: { createdBy: 'A', status: 'pending' } },
    { id: 'e2', data: { createdBy: 'B', status: 'pending' } },
    { id: 'e3', data: { createdBy: 'Z', status: 'approved' } },
    { id: 'e4', data: { createdBy: 'A', status: 'approved', source: 'submission' } },
    { id: 'e5', data: { createdBy: 'B', status: 'approved', source: 'submission' } },
  ];

  it('TC-012: dry-run (default) performs no writes and reports the counts', async () => {
    const { firestore, update, runTransaction } = makeFirestore(events, ['A'], ['B']);
    const report = await runEventSourceBackfill(firestore, { isCommit: false });
    expect(update).not.toHaveBeenCalled();
    expect(runTransaction).not.toHaveBeenCalled();
    expect(report.stats).toMatchObject({
      total: 5,
      toWrite: 3,
      pendingImport: 1,
      pendingSubmission: 1,
      orphanCount: 1,
      orphanIds: ['e3'],
    });
    expect(report.written).toBe(0);
  });

  it('TC-013: --commit updates only the 3 missing docs, payload is just { source }', async () => {
    const { firestore, update } = makeFirestore(events, ['A'], ['B']);
    const report = await runEventSourceBackfill(firestore, { isCommit: true });
    expect(report.written).toBe(3);
    expect(update).toHaveBeenCalledTimes(3);
    const payloads = update.mock.calls.map(c => c[1]);
    expect(payloads).toEqual([
      { source: 'import' },
      { source: 'submission' },
      { source: 'submission' },
    ]);
    for (const p of payloads) expect(p).not.toHaveProperty('updatedAt');
  });

  it('TC-015: skips a doc that gained a source inside the transaction', async () => {
    const { firestore, update, liveData } = makeFirestore(events, ['A'], ['B']);
    liveData.e1 = { createdBy: 'A', source: 'submission' };
    const report = await runEventSourceBackfill(firestore, { isCommit: true });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls.map(c => c[0].id)).toEqual(['e2', 'e3']);
    expect(report).toMatchObject({ written: 2, skippedRace: 1 });
  });
});

describe('applyEventSourceBackfill', () => {
  it('does nothing for an empty plan', async () => {
    const { firestore, runTransaction } = makeFirestore([], [], []);
    expect(await applyEventSourceBackfill(firestore, [])).toEqual({ written: 0, skippedRace: 0 });
    expect(runTransaction).not.toHaveBeenCalled();
  });
});
