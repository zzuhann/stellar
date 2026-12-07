import { Response } from 'express';
import { EventService } from '../../src/services/eventService';
import { AdminService } from '../../src/services/adminService';
import { EventController } from '../../src/controllers/eventController';
import { AuthenticatedRequest } from '../../src/middleware/auth';
import { CreateEventData, UpdateEventData } from '../../src/models/types';
import { cache } from '../../src/utils/cache';

const mockSyncEventVenue = jest.fn();

jest.mock('../../src/config/firebase', () => ({
  hasFirebaseConfig: true,
  db: { collection: jest.fn(), batch: jest.fn(), runTransaction: jest.fn() },
}));

jest.mock('../../src/utils/firestoreTimeout', () => ({
  withTimeoutAndRetry: jest.fn((fn: () => unknown) => fn()),
}));

jest.mock('../../src/services/eventVenueSync', () => ({
  syncEventVenue: (...args: unknown[]) => mockSyncEventVenue(...args),
}));

jest.mock('../../src/services/userService', () => ({
  UserService: jest.fn().mockImplementation(() => ({
    isAnonymousUser: jest.fn().mockResolvedValue(false),
    getUserById: jest.fn().mockResolvedValue({ displayName: 'Fan' }),
  })),
}));

jest.mock('../../src/services/emailService', () => ({
  sendEventApprovalEmails: jest.fn().mockResolvedValue(undefined),
  sendEventSubmissionNotification: jest.fn().mockResolvedValue(undefined),
  sendEventRejectionEmails: jest.fn().mockResolvedValue(undefined),
}));

const email = jest.requireMock('../../src/services/emailService') as Record<string, jest.Mock>;
const firebase = jest.requireMock('../../src/config/firebase');

const mockBatchUpdate = jest.fn();
const mockBatchCommit = jest.fn();
const docs: Record<string, { get: jest.Mock; update: jest.Mock }> = {};
const newDocRef = { id: 'new-event', set: jest.fn() };
const queryResult: { docs: Array<{ id: string; data: () => Record<string, unknown> }> } = {
  docs: [],
};

const addDoc = (id: string, data: Record<string, unknown>) => {
  docs[id] = {
    get: jest.fn().mockResolvedValue({ exists: true, id, data: () => data }),
    update: jest.fn().mockResolvedValue(undefined),
  };
};

const query: Record<string, jest.Mock> = {};
query.where = jest.fn(() => query);
query.orderBy = jest.fn(() => query);
query.limit = jest.fn(() => query);
query.get = jest.fn(() =>
  Promise.resolve({ docs: queryResult.docs, empty: queryResult.docs.length === 0 })
);

beforeEach(() => {
  jest.clearAllMocks();
  cache.clearPattern('admin:events:');
  for (const key of Object.keys(docs)) delete docs[key];
  queryResult.docs = [];
  newDocRef.set.mockReset().mockResolvedValue(undefined);
  mockSyncEventVenue.mockReset().mockResolvedValue(undefined);
  mockBatchCommit.mockReset().mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  firebase.db.batch.mockReturnValue({ update: mockBatchUpdate, commit: mockBatchCommit });
  firebase.db.collection.mockImplementation((name: string) => {
    if (name === 'artists') {
      return {
        doc: () => ({
          get: jest.fn().mockResolvedValue({
            exists: true,
            data: () => ({ status: 'approved', stageName: '藝人', slug: 'artist' }),
          }),
        }),
      };
    }
    return {
      doc: (id?: string) => (id ? docs[id] : newDocRef),
      where: query.where,
      orderBy: query.orderBy,
      get: query.get,
    };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

const baseEvent = (source?: unknown): CreateEventData =>
  ({
    artistIds: ['artist-1'],
    title: '測試活動',
    description: '',
    location: { name: '場地', address: '台北', coordinates: { lat: 25, lng: 121 } },
    datetime: { start: '2027-01-01T00:00:00.000Z', end: '2027-01-02T00:00:00.000Z' },
    socialMedia: { instagram: 'foo' },
    ...(source !== undefined && { source }),
  }) as unknown as CreateEventData;

const writtenSource = () => newDocRef.set.mock.calls[0][0].source;

describe('EventService.createEvent source', () => {
  const service = () => new EventService();

  it('TC-001: non-admin with source=import gets 403 before any write or email', async () => {
    await expect(
      service().createEvent(baseEvent('import'), 'u1', 'u@x.com', 'user')
    ).rejects.toMatchObject({ statusCode: 403, code: 'EVENT_SOURCE_FORBIDDEN' });
    expect(newDocRef.set).not.toHaveBeenCalled();
    expect(email.sendEventSubmissionNotification).not.toHaveBeenCalled();
  });

  it('TC-002: missing userRole is treated as non-admin (fail-closed)', async () => {
    await expect(service().createEvent(baseEvent('import'), 'u1', 'u@x.com')).rejects.toMatchObject(
      { statusCode: 403, code: 'EVENT_SOURCE_FORBIDDEN' }
    );
    expect(newDocRef.set).not.toHaveBeenCalled();
    expect(email.sendEventSubmissionNotification).not.toHaveBeenCalled();
  });

  it('TC-004: admin with source=import writes import', async () => {
    await service().createEvent(baseEvent('import'), 'a1', 'a@x.com', 'admin');
    expect(writtenSource()).toBe('import');
  });

  it.each([
    ['admin', undefined],
    ['user', undefined],
    ['admin', 'submission'],
  ])('TC-005: role=%s source=%s writes submission', async (role, source) => {
    await service().createEvent(baseEvent(source), 'u1', 'u@x.com', role);
    expect(newDocRef.set.mock.calls[0][0]).toHaveProperty('source', 'submission');
  });
});

describe('EventService update paths never touch source', () => {
  const existing = (source?: string) => ({
    status: 'pending',
    title: 't',
    createdBy: 'owner',
    createdByEmail: 'fan@example.com',
    artists: [{ id: 'artist-1' }],
    ...(source && { source }),
  });

  it.each([
    ['owner', 'owner', 'user'],
    ['admin', 'admin-1', 'admin'],
  ])('TC-008: updateEvent by %s sends no source key', async (_label, uid, role) => {
    addDoc('e1', existing('import'));
    // A stray source that slipped past Zod must still not reach the payload.
    const data = { title: '新標題', source: 'submission' } as unknown as UpdateEventData;
    await new EventService().updateEvent('e1', data, uid, role);
    const payload = mockSyncEventVenue.mock.calls[0][1];
    expect(payload).toHaveProperty('title', '新標題');
    expect(payload).not.toHaveProperty('source');
  });

  it.each([
    ['import', 'updateEventStatus approve'],
    [undefined, 'updateEventStatus approve'],
    ['import', 'batchUpdateEventStatus'],
    [undefined, 'batchUpdateEventStatus'],
    ['import', 'resubmitEvent'],
    [undefined, 'resubmitEvent'],
  ])('TC-010: source=%s via %s leaves source untouched', async (source, path) => {
    const rejected = path === 'resubmitEvent';
    addDoc('e1', { ...existing(source), ...(rejected && { status: 'rejected' }) });
    const svc = new EventService();
    if (path === 'resubmitEvent') await svc.resubmitEvent('e1', 'owner');
    else if (path === 'batchUpdateEventStatus')
      await svc.batchUpdateEventStatus([{ eventId: 'e1', status: 'approved' }]);
    else await svc.updateEventStatus('e1', 'approved');

    const payload =
      path === 'batchUpdateEventStatus'
        ? mockBatchUpdate.mock.calls[0][1]
        : docs.e1.update.mock.calls[0][0];
    expect(payload).not.toHaveProperty('source');
  });
});

describe('EventService.getPendingEvents source normalization (TC-016)', () => {
  it('returns all five docs with normalized source, other fields untouched', async () => {
    queryResult.docs = [
      { id: 'a', data: () => ({ title: 'a', source: 'import' }) },
      { id: 'b', data: () => ({ title: 'b', source: 'submission' }) },
      { id: 'c', data: () => ({ title: 'c' }) },
      { id: 'd', data: () => ({ title: 'd', source: 'foo' }) },
      { id: 'e', data: () => ({ title: 'e', source: null }) },
    ];
    const result = await new EventService().getPendingEvents();
    expect(result.map(e => e.source)).toEqual([
      'import',
      'submission',
      'submission',
      'submission',
      'submission',
    ]);
    expect(result.map(e => e.title)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(result.map(e => e.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('AdminService.getAdminEvents source normalization', () => {
  const variants: Array<[string, unknown, 'import' | 'submission']> = [
    ['import', 'import', 'import'],
    ['submission', 'submission', 'submission'],
    ['missing', undefined, 'submission'],
    ['invalid', 'foo', 'submission'],
    ['null', null, 'submission'],
  ];
  const withSource = (title: string, source: unknown) =>
    source === undefined ? { title } : { title, source };

  it.each(variants)('TC-017: id path, source %s', async (_label, source, expected) => {
    addDoc('e1', withSource('e1', source));
    const result = await new AdminService().getAdminEvents({ id: 'e1' });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].source).toBe(expected);
  });

  it.each(variants)('TC-017: slug path, source %s', async (_label, source, expected) => {
    queryResult.docs = [{ id: 'e1', data: () => withSource('e1', source) }];
    const result = await new AdminService().getAdminEvents({ slug: 's' });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].source).toBe(expected);
  });

  it('TC-017: list path keeps all five docs with normalized source', async () => {
    queryResult.docs = variants.map(([label, source]) => ({
      id: label,
      data: () => withSource(label, source),
    }));
    const result = await new AdminService().getAdminEvents({});
    expect(result.pagination.total).toBe(5);
    expect(result.data.map(e => [e.id, e.source])).toEqual(
      variants.map(([label, , expected]) => [label, expected])
    );
  });

  it('TC-019: cached raw docs are normalized on read without being mutated', async () => {
    const raw = [{ id: 'a', title: 'a' }];
    cache.set('admin:events:all', raw, 60);
    const result = await new AdminService().getAdminEvents({});
    expect(result.data[0].source).toBe('submission');
    expect(raw[0]).not.toHaveProperty('source');
    expect(cache.get<typeof raw>('admin:events:all')?.[0]).not.toHaveProperty('source');
  });
});

describe('responses without source (owner-facing)', () => {
  it('TC-021: getUserSubmittedEventsPaginated strips source and createdByEmail from every event', async () => {
    queryResult.docs = [
      {
        id: 'a',
        data: () => ({
          title: 'a',
          status: 'approved',
          source: 'import',
          createdByEmail: 'fan@example.com',
        }),
      },
      { id: 'b', data: () => ({ title: 'b', status: 'pending', source: 'submission' }) },
      { id: 'c', data: () => ({ title: 'c', status: 'pending' }) },
    ];
    const result = await new EventService().getUserSubmittedEventsPaginated('u1');
    expect(result.events).toHaveLength(3);
    for (const e of result.events) {
      expect(e).not.toHaveProperty('source');
      expect(e).not.toHaveProperty('createdByEmail');
    }
  });

  it.each(['updateEvent', 'resubmitEvent'])(
    'TC-022: %s response has neither source nor createdByEmail',
    async path => {
      addDoc('e1', {
        status: 'rejected',
        createdBy: 'owner',
        createdByEmail: 'fan@example.com',
        source: 'import',
        artists: [],
      });
      const svc = new EventService();
      const result =
        path === 'updateEvent'
          ? await svc.updateEvent('e1', { title: 'x' }, 'owner', 'user')
          : await svc.resubmitEvent('e1', 'owner');
      expect(result).not.toHaveProperty('source');
      expect(result).not.toHaveProperty('createdByEmail');
      expect(result).toMatchObject({ id: 'e1', createdBy: 'owner' });
    }
  );
});

describe('EventController.createEvent response (TC-023)', () => {
  it('passes req.user.role to the service and strips source and createdByEmail from 201', async () => {
    const created = {
      id: 'e1',
      title: 't',
      source: 'import',
      createdByEmail: 'a@x.com',
    };
    const createEvent = jest.fn().mockResolvedValue(created);
    jest.spyOn(EventService.prototype, 'createEvent').mockImplementation(createEvent as never);
    const json = jest.fn();
    const res = { status: jest.fn().mockReturnThis(), json } as unknown as Response;
    const req = {
      body: {
        artistIds: ['a'],
        title: 't',
        location: { name: 'l' },
        datetime: {},
        source: 'import',
      },
      user: { uid: 'a1', email: 'a@x.com', role: 'admin' },
    } as unknown as AuthenticatedRequest;

    await new EventController().createEvent(req, res);

    expect(createEvent.mock.calls[0][3]).toBe('admin');
    const body = json.mock.calls[0][0];
    expect(body).not.toHaveProperty('source');
    expect(body).not.toHaveProperty('createdByEmail');
    expect(body.id).toBe('e1');
  });
});
