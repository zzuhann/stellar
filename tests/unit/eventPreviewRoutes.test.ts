import request from 'supertest';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

// Host preview link: GET preview, POST publish, POST claim, POST admin preview-key.
// Firestore is an in-memory fake; transactions run one at a time like Firestore's serialized commits.

type Doc = Record<string, unknown>;
const store: Record<string, Record<string, Doc>> = {};
const mockVerifyIdToken = jest.fn();
const mockSyncEventVenue = jest.fn();
const mockAutoId = { n: 0 };

const isDelete = (v: unknown) => {
  try {
    return FieldValue.delete().isEqual(v as FieldValue);
  } catch {
    return false;
  }
};

function applyUpdate(col: string, id: string, update: Doc) {
  const doc = store[col]?.[id];
  if (!doc) throw new Error(`No document to update: ${col}/${id}`);
  for (const [key, value] of Object.entries(update)) {
    if (isDelete(value)) delete doc[key];
    else doc[key] = value;
  }
}

function docRef(col: string, id: string) {
  return {
    id,
    __col: col,
    get: () => Promise.resolve(snapshot(col, id)),
    update: (u: Doc) => Promise.resolve(applyUpdate(col, id, u)),
    set: (d: Doc) => {
      (store[col] ??= {})[id] = { ...d };
      return Promise.resolve();
    },
    delete: () => {
      delete store[col]?.[id];
      return Promise.resolve();
    },
  };
}
type Ref = ReturnType<typeof docRef>;

function snapshot(col: string, id: string) {
  const data = store[col]?.[id];
  return {
    id,
    exists: !!data,
    ref: docRef(col, id),
    data: () => (data ? { ...data } : undefined),
  };
}

function query(col: string, filters: Array<[string, unknown]>) {
  const q = {
    where: (field: string, _op: string, value: unknown) => query(col, [...filters, [field, value]]),
    orderBy: () => q,
    limit: () => q,
    get: () => {
      const ids = Object.keys(store[col] ?? {}).filter(id =>
        filters.every(([f, v]) => store[col][id][f] === v)
      );
      return Promise.resolve({ docs: ids.map(id => snapshot(col, id)), empty: ids.length === 0 });
    },
  };
  return q;
}

let txQueue: Promise<unknown> = Promise.resolve();

jest.mock('@sentry/node', () => ({
  ...jest.requireActual('@sentry/node'),
  captureException: jest.fn(),
}));

jest.mock('../../src/config/firebase', () => ({
  hasFirebaseConfig: true,
  auth: { verifyIdToken: (token: string) => mockVerifyIdToken(token) },
  db: {
    collection: (col: string) => ({
      doc: (id?: string) => docRef(col, id ?? `auto${++mockAutoId.n}`),
      where: (f: string, op: string, v: unknown) => query(col, []).where(f, op, v),
      get: () => query(col, []).get(),
    }),
    getAll: (...refs: Ref[]) => Promise.all(refs.map(r => r.get())),
    batch: () => {
      const ops: Array<[Ref, Doc]> = [];
      return {
        update: (ref: Ref, u: Doc) => ops.push([ref, u]),
        commit: () => {
          ops.forEach(([ref, u]) => applyUpdate(ref.__col, ref.id, u));
          return Promise.resolve();
        },
      };
    },
    runTransaction: (fn: (tx: unknown) => Promise<unknown>) => {
      const run = txQueue.then(async () => {
        const writes: Array<[Ref, Doc]> = [];
        const result = await fn({
          get: (ref: Ref) => ref.get(),
          update: (ref: Ref, u: Doc) => writes.push([ref, u]),
        });
        writes.forEach(([ref, u]) => applyUpdate(ref.__col, ref.id, u));
        return result;
      });
      txQueue = run.catch(() => undefined);
      return run;
    },
  },
}));

jest.mock('../../src/utils/firestoreTimeout', () => ({
  withTimeoutAndRetry: jest.fn((fn: () => unknown) => fn()),
}));

jest.mock('../../src/services/eventVenueSync', () => ({
  syncEventVenue: (...args: unknown[]) => mockSyncEventVenue(...args),
}));

jest.mock('../../src/services/emailService', () => ({
  ...jest.requireActual('../../src/services/emailService'),
  sendEventApprovalEmails: jest.fn().mockResolvedValue(undefined),
  sendEventSubmissionNotification: jest.fn().mockResolvedValue(undefined),
  sendHostPreviewActionNotification: jest.fn().mockResolvedValue(undefined),
}));

import app from '../../src/app';
import { generatePreviewKey } from '../../src/utils/eventPreview';

const email = jest.requireMock('../../src/services/emailService') as Record<string, jest.Mock>;

const KEY = generatePreviewKey();
const day = 24 * 60 * 60 * 1000;
const future = (days: number) => Timestamp.fromMillis(Date.now() + days * day);
const seconds = (days: number) => ({
  _seconds: Math.floor((Date.now() + days * day) / 1000),
  _nanoseconds: 0,
});

const importEvent = (extra: Doc = {}): Doc => ({
  slug: 'artist-20270101-imp1',
  title: '匯入的生咖',
  description: '說明',
  artists: [{ id: 'artist-1', name: 'Artist', slug: 'artist' }],
  location: { name: 'Cafe', address: '台北市', coordinates: { lat: 25, lng: 121 } },
  datetime: { start: future(1), end: future(3) },
  socialMedia: { instagram: 'host' },
  source: 'import',
  previewKey: KEY,
  status: 'pending',
  createdBy: 'admin-uid',
  createdByEmail: 'admin@stellar.example',
  createdAt: Timestamp.now(),
  updatedAt: Timestamp.now(),
  ...extra,
});

const tokens: Record<string, Doc> = {
  'admin-token': {
    uid: 'admin-uid',
    email: 'admin@stellar.example',
    firebase: { sign_in_provider: 'google.com' },
  },
  'host-token': {
    uid: 'host-uid',
    email: 'host@example.com',
    firebase: { sign_in_provider: 'google.com' },
  },
  'host2-token': {
    uid: 'host2-uid',
    email: 'host2@example.com',
    firebase: { sign_in_provider: 'google.com' },
  },
  'guest-token': { uid: 'guest-uid', firebase: { sign_in_provider: 'anonymous' } },
  'password-token': {
    uid: 'pw-uid',
    email: 'pw@example.com',
    firebase: { sign_in_provider: 'password' },
  },
};

// null = no k in the URL at all
const preview = (id = 'imp1', k: string | null = KEY) =>
  request(app)
    .get(`/api/events/${id}/preview`)
    .query(k === null ? {} : { k });
const publish = (id = 'imp1', k = KEY) =>
  request(app).post(`/api/events/${id}/preview/publish`).send({ k });
const claim = (token: string, id = 'imp1', k = KEY) =>
  request(app)
    .post(`/api/events/${id}/preview/claim`)
    .set('Authorization', `Bearer ${token}`)
    .send({ k });
const regenerate = (token: string, id = 'imp1') =>
  request(app).post(`/api/admin/events/${id}/preview-key`).set('Authorization', `Bearer ${token}`);

beforeEach(() => {
  jest.clearAllMocks();
  for (const key of Object.keys(store)) delete store[key];
  store.users = {
    'admin-uid': { role: 'admin', email: 'admin@stellar.example', displayName: 'Admin' },
    'host-uid': { role: 'user', email: 'host@example.com' },
    'host2-uid': { role: 'user', email: 'host2@example.com' },
  };
  store.artists = { 'artist-1': { status: 'approved', stageName: 'Artist', activeEventIds: [] } };
  store.coffeeEvents = { imp1: importEvent() };
  mockSyncEventVenue.mockReset().mockResolvedValue(undefined);
  mockVerifyIdToken.mockImplementation((token: string) =>
    tokens[token] ? Promise.resolve(tokens[token]) : Promise.reject(new Error('bad token'))
  );
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /api/events/:id/preview', () => {
  it('valid link → state valid with the public event, no secrets, noindex', async () => {
    const res = await preview();

    expect(res.status).toBe(200);
    expect(res.headers['x-robots-tag']).toBe('noindex');
    expect(res.body.state).toBe('valid');
    expect(res.body.event).toMatchObject({ id: 'imp1', title: '匯入的生咖', status: 'pending' });
    expect(res.body.event).not.toHaveProperty('previewKey');
    expect(res.body.event).not.toHaveProperty('createdByEmail');
    expect(res.body.event).not.toHaveProperty('source');
    expect(JSON.stringify(res.body)).not.toContain(KEY);
    expect(JSON.stringify(res.body)).not.toContain('admin@stellar.example');
  });

  const invalidCases: Array<[string, () => void, string | null]> = [
    ['wrong key', () => undefined, 'wrong-key'],
    ['no key', () => undefined, null],
    [
      'claimed by a host',
      () => Object.assign(store.coffeeEvents.imp1, { createdBy: 'host-uid' }),
      KEY,
    ],
    ['rejected', () => Object.assign(store.coffeeEvents.imp1, { status: 'rejected' }), KEY],
    [
      'ended',
      () =>
        Object.assign(store.coffeeEvents.imp1, {
          datetime: { start: future(-3), end: future(-1) },
        }),
      KEY,
    ],
    ['not an import', () => Object.assign(store.coffeeEvents.imp1, { source: 'submission' }), KEY],
    ['old import without a key', () => delete store.coffeeEvents.imp1.previewKey, KEY],
    ['deleted', () => delete store.coffeeEvents.imp1, KEY],
  ];

  it.each(invalidCases)('%s → state invalid and nothing else', async (_label, arrange, key) => {
    arrange();
    const res = await preview('imp1', key);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'invalid' });
  });

  it('approved with the right key → published with the slug; wrong key stays invalid', async () => {
    store.coffeeEvents.imp1.status = 'approved';

    expect((await preview()).body).toEqual({
      state: 'published',
      id: 'imp1',
      slug: 'artist-20270101-imp1',
    });
    expect((await preview('imp1', 'nope')).body).toEqual({ state: 'invalid' });
  });

  it('does not resolve by slug', async () => {
    const res = await preview('artist-20270101-imp1');
    expect(res.body).toEqual({ state: 'invalid' });
  });
});

describe('POST /api/events/:id/preview/publish', () => {
  it('approves through the review path, notifies admins, then a second publish is 409', async () => {
    const res = await publish();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'published', id: 'imp1', slug: 'artist-20270101-imp1' });
    expect(store.coffeeEvents.imp1.status).toBe('approved');
    expect(store.coffeeEvents.imp1.rejectedReason).toBeNull();
    // Same side effects as an admin approval
    expect(store.artists['artist-1'].activeEventIds).toEqual(['imp1']);
    expect(email.sendHostPreviewActionNotification).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'published', eventId: 'imp1', eventTitle: '匯入的生咖' })
    );
    // The submitter is an admin, so the approval mail helper is told to skip it
    const [, , isAdminUser] = email.sendEventApprovalEmails.mock.calls[0];
    await expect(isAdminUser('admin-uid')).resolves.toBe(true);

    const again = await publish();
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('PREVIEW_LINK_INVALID');
    expect(email.sendHostPreviewActionNotification).toHaveBeenCalledTimes(1);

    // The link now points to the public page
    expect((await preview()).body.state).toBe('published');
  });

  it('publishes into the public detail API without leaking the key', async () => {
    await publish();
    const res = await request(app).get('/api/events/imp1');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'imp1', status: 'approved' });
    expect(res.body).not.toHaveProperty('previewKey');
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it.each([
    ['wrong key', 'wrong-key'],
    ['old key', generatePreviewKey()],
  ])('%s → 409 and nothing changes', async (_label, k) => {
    const res = await publish('imp1', k);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PREVIEW_LINK_INVALID');
    expect(store.coffeeEvents.imp1.status).toBe('pending');
    expect(email.sendHostPreviewActionNotification).not.toHaveBeenCalled();
  });

  it('unknown event → the same 409', async () => {
    const res = await publish('missing');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PREVIEW_LINK_INVALID');
  });

  it('missing k → 400', async () => {
    const res = await request(app).post('/api/events/imp1/preview/publish').send({});
    expect(res.status).toBe(400);
    expect(store.coffeeEvents.imp1.status).toBe('pending');
  });
});

describe('POST /api/events/:id/preview/claim', () => {
  it('Google user takes over: createdBy/createdByEmail change, status stays pending', async () => {
    const res = await claim('host-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'claimed', id: 'imp1', slug: 'artist-20270101-imp1' });
    expect(store.coffeeEvents.imp1).toMatchObject({
      createdBy: 'host-uid',
      createdByEmail: 'host@example.com',
      status: 'pending',
    });
    expect(email.sendHostPreviewActionNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'claimed',
        eventId: 'imp1',
        claimerEmail: 'host@example.com',
      })
    );

    // Link is now invalid for reading, publishing and claiming again
    expect((await preview()).body).toEqual({ state: 'invalid' });
    const pub = await publish();
    expect(pub.status).toBe(409);
    expect(store.coffeeEvents.imp1.status).toBe('pending');
    const second = await claim('host2-token');
    expect(second.status).toBe(409);
    expect(store.coffeeEvents.imp1.createdBy).toBe('host-uid');
  });

  it('two claims at the same time: exactly one wins', async () => {
    const [a, b] = await Promise.all([claim('host-token'), claim('host2-token')]);

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? 'host-uid' : 'host2-uid';
    expect(store.coffeeEvents.imp1.createdBy).toBe(winner);
  });

  it.each([
    ['guest (anonymous)', 'guest-token'],
    ['email/password', 'password-token'],
  ])('%s → 403 and the link stays valid', async (_label, token) => {
    const res = await claim(token);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PREVIEW_CLAIM_GOOGLE_REQUIRED');
    expect(store.coffeeEvents.imp1.createdBy).toBe('admin-uid');
    expect((await preview()).body.state).toBe('valid');
  });

  it('admin account → 403, no mail, link stays valid', async () => {
    const res = await claim('admin-token');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PREVIEW_CLAIM_ADMIN');
    expect(store.coffeeEvents.imp1.createdBy).toBe('admin-uid');
    expect(email.sendHostPreviewActionNotification).not.toHaveBeenCalled();
    expect((await preview()).body.state).toBe('valid');
  });

  it('no token → 401', async () => {
    const res = await request(app).post('/api/events/imp1/preview/claim').send({ k: KEY });
    expect(res.status).toBe(401);
  });

  it('wrong key → 409', async () => {
    const res = await claim('host-token', 'imp1', 'wrong');
    expect(res.status).toBe(409);
    expect(store.coffeeEvents.imp1.createdBy).toBe('admin-uid');
  });

  it('claimed event shows up in the host’s submissions without the key', async () => {
    await claim('host-token');
    const res = await request(app)
      .get('/api/users/me/submissions/events')
      .set('Authorization', 'Bearer host-token');

    expect(res.status).toBe(200);
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0]).toMatchObject({ id: 'imp1', status: 'pending' });
    expect(res.body.events[0]).not.toHaveProperty('previewKey');
    expect(res.body.events[0]).not.toHaveProperty('createdByEmail');
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it('after a claim the host’s PUT response carries no key either', async () => {
    await claim('host-token');
    const res = await request(app)
      .put('/api/events/imp1')
      .set('Authorization', 'Bearer host-token')
      .send({ title: '主辦改的標題' });

    // The owner check passed (the host now owns it); the write itself goes through the mocked venue sync
    expect(res.status).toBe(200);
    expect(mockSyncEventVenue).toHaveBeenCalledWith(
      'imp1',
      expect.objectContaining({ title: '主辦改的標題' })
    );
    expect(res.body).not.toHaveProperty('previewKey');
  });
});

describe('POST /api/admin/events/:id/preview-key', () => {
  it('admin gets a new key; the old link stops working, the new one works', async () => {
    const res = await regenerate('admin-token');

    expect(res.status).toBe(200);
    expect(res.body.id).toBe('imp1');
    expect(res.body.previewKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.body.previewKey).not.toBe(KEY);
    expect((await preview('imp1', KEY)).body).toEqual({ state: 'invalid' });
    expect((await preview('imp1', res.body.previewKey)).body.state).toBe('valid');
    expect((await publish('imp1', KEY)).status).toBe(409);
  });

  it('gives an old import (no key yet) its first key', async () => {
    delete store.coffeeEvents.imp1.previewKey;
    const res = await regenerate('admin-token');
    expect(res.status).toBe(200);
    expect((await preview('imp1', res.body.previewKey)).body.state).toBe('valid');
  });

  it('non-admin → 403, key unchanged', async () => {
    const res = await regenerate('host-token');
    expect(res.status).toBe(403);
    expect(store.coffeeEvents.imp1.previewKey).toBe(KEY);
  });

  it('not an import → 409; missing → 404', async () => {
    store.coffeeEvents.sub1 = importEvent({ source: 'submission', previewKey: undefined });
    expect((await regenerate('admin-token', 'sub1')).status).toBe(409);
    expect((await regenerate('admin-token', 'nope')).status).toBe(404);
  });
});

describe('admin lists tell "waiting for host" from "host took over"', () => {
  it('GET /api/events/admin/pending and /api/admin/events add createdByRole and previewKey', async () => {
    store.coffeeEvents.imp2 = importEvent({ slug: 's2', createdBy: 'host-uid' });

    const pending = await request(app)
      .get('/api/events/admin/pending')
      .set('Authorization', 'Bearer admin-token');
    expect(pending.status).toBe(200);
    const byId = Object.fromEntries(
      (pending.body as Doc[]).map(e => [e.id, [e.createdByRole, e.previewKey]])
    );
    expect(byId).toEqual({ imp1: ['admin', KEY], imp2: ['user', KEY] });

    const list = await request(app)
      .get('/api/admin/events')
      .set('Authorization', 'Bearer admin-token');
    expect(list.status).toBe(200);
    const roles = Object.fromEntries((list.body.data as Doc[]).map(e => [e.id, e.createdByRole]));
    expect(roles).toEqual({ imp1: 'admin', imp2: 'user' });
  });
});

describe('DELETE /api/events/:id notifies admins when a host deletes a claimed import', () => {
  const del = (token: string, id = 'imp1') =>
    request(app).delete(`/api/events/${id}`).set('Authorization', `Bearer ${token}`);

  it('host deletes the import they claimed → deleted, admins mailed with the host email', async () => {
    await claim('host-token');
    jest.clearAllMocks();

    const res = await del('host-token');

    expect(res.status).toBe(200);
    expect(store.coffeeEvents.imp1).toBeUndefined();
    expect(email.sendHostPreviewActionNotification).toHaveBeenCalledTimes(1);
    expect(email.sendHostPreviewActionNotification).toHaveBeenCalledWith({
      action: 'deleted',
      eventId: 'imp1',
      eventTitle: '匯入的生咖',
      claimerEmail: 'host@example.com',
    });
  });

  it('admin deletes an import → no mail', async () => {
    const res = await del('admin-token');

    expect(res.status).toBe(200);
    expect(store.coffeeEvents.imp1).toBeUndefined();
    expect(email.sendHostPreviewActionNotification).not.toHaveBeenCalled();
  });

  it('submitter deletes a normal submission → no mail', async () => {
    store.coffeeEvents.sub1 = importEvent({
      source: 'submission',
      previewKey: undefined,
      createdBy: 'host-uid',
      createdByEmail: 'host@example.com',
    });

    const res = await del('host-token', 'sub1');

    expect(res.status).toBe(200);
    expect(store.coffeeEvents.sub1).toBeUndefined();
    expect(email.sendHostPreviewActionNotification).not.toHaveBeenCalled();
  });

  it('mail failure does not fail the delete', async () => {
    await claim('host-token');
    email.sendHostPreviewActionNotification.mockRejectedValueOnce(new Error('resend down'));

    const res = await del('host-token');

    expect(res.status).toBe(200);
    expect(store.coffeeEvents.imp1).toBeUndefined();
  });
});

describe('creating an import returns the key to the admin', () => {
  it('POST /api/events with source=import → 201 with previewKey; stored key matches', async () => {
    const res = await request(app)
      .post('/api/events')
      .set('Authorization', 'Bearer admin-token')
      .send({
        artistIds: ['artist-1'],
        title: '新匯入',
        description: '',
        location: { name: 'Cafe', address: '台北市', coordinates: { lat: 25, lng: 121 } },
        datetime: { start: seconds(1), end: seconds(2) },
        socialMedia: { instagram: 'host' },
        source: 'import',
      });

    expect(res.status).toBe(201);
    expect(res.body.previewKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(store.coffeeEvents[res.body.id].previewKey).toBe(res.body.previewKey);
    expect(res.body).not.toHaveProperty('source');
    expect(res.body).not.toHaveProperty('createdByEmail');
    expect((await preview(res.body.id, res.body.previewKey)).body.state).toBe('valid');
  });

  it('a normal submission gets no previewKey', async () => {
    const res = await request(app)
      .post('/api/events')
      .set('Authorization', 'Bearer host-token')
      .send({
        artistIds: ['artist-1'],
        title: '粉絲投稿',
        description: '',
        location: { name: 'Cafe', address: '台北市', coordinates: { lat: 25, lng: 121 } },
        datetime: { start: seconds(1), end: seconds(2) },
        socialMedia: { instagram: 'host' },
      });

    expect(res.status).toBe(201);
    expect(res.body).not.toHaveProperty('previewKey');
    expect(store.coffeeEvents[res.body.id]).not.toHaveProperty('previewKey');
  });
});
