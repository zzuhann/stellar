import { EventService } from '../../src/services/eventService';
import { sendEventApprovalEmails } from '../../src/services/emailService';

// An event an admin still owns (imported on a host's behalf) gets no "approved" mail,
// on single and batch review. Real emailService; only Resend is mocked.

const mockSend = jest.fn();
const mockSyncEventVenue = jest.fn();
const docs: Record<string, { get: jest.Mock; update: jest.Mock }> = {};
const users: Record<string, { role: string; displayName?: string }> = {
  'admin-uid': { role: 'admin', displayName: 'Admin' },
  'fan-uid': { role: 'user', displayName: 'Fan' },
};

jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

jest.mock('../../src/config/firebase', () => {
  // emailService reads the key at import time, which happens after this module loads
  process.env.RESEND_API_KEY = 'test-key';
  return {
    hasFirebaseConfig: true,
    db: { collection: jest.fn(), batch: jest.fn(), runTransaction: jest.fn() },
  };
});

jest.mock('../../src/utils/firestoreTimeout', () => ({
  withTimeoutAndRetry: jest.fn((fn: () => unknown) => fn()),
}));

jest.mock('../../src/services/eventVenueSync', () => ({
  syncEventVenue: (...args: unknown[]) => mockSyncEventVenue(...args),
}));

jest.mock('../../src/services/userService', () => ({
  UserService: jest.fn().mockImplementation(() => ({
    isAnonymousUser: jest.fn().mockResolvedValue(false),
    getUserById: (uid: string) =>
      uid === 'broken-uid'
        ? Promise.reject(new Error('firestore timeout'))
        : Promise.resolve(users[uid] ?? null),
  })),
}));

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
};
const recipients = () => mockSend.mock.calls.map(([payload]) => (payload as { to: string }).to);

const addDoc = (id: string, data: Record<string, unknown>) => {
  docs[id] = {
    get: jest.fn().mockResolvedValue({ exists: true, id, data: () => data }),
    update: jest.fn().mockResolvedValue(undefined),
  };
};
const adminImport = (title: string) => ({
  status: 'pending',
  source: 'import',
  title,
  createdBy: 'admin-uid',
  createdByEmail: 'admin@stellar.example',
});
const fanEvent = (title: string) => ({
  status: 'pending',
  title,
  createdBy: 'fan-uid',
  createdByEmail: 'fan@example.com',
});

beforeEach(() => {
  jest.clearAllMocks();
  for (const key of Object.keys(docs)) delete docs[key];
  mockSend.mockReset().mockResolvedValue({ data: { id: 'x' }, error: null });
  mockSyncEventVenue.mockReset().mockResolvedValue(undefined);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const firebase = jest.requireMock('../../src/config/firebase');
  (firebase.db.collection as jest.Mock).mockReturnValue({ doc: (id: string) => docs[id] });
  (firebase.db.batch as jest.Mock).mockReturnValue({
    update: jest.fn(),
    commit: jest.fn().mockResolvedValue(undefined),
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('approval mail skips admin submitters', () => {
  it('single review: admin-owned import is approved without a mail', async () => {
    addDoc('e1', adminImport('匯入活動'));

    await new EventService().updateEventStatus('e1', 'approved');
    await flush();

    expect(docs.e1.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'approved' }));
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('single review: a fan submission still gets the mail', async () => {
    addDoc('e1', fanEvent('粉絲活動'));

    await new EventService().updateEventStatus('e1', 'approved');
    await flush();

    expect(recipients()).toEqual(['fan@example.com']);
  });

  it('batch review: only the fan is mailed', async () => {
    addDoc('e1', adminImport('匯入甲'));
    addDoc('e2', fanEvent('粉絲乙'));
    addDoc('e3', adminImport('匯入丙'));

    await new EventService().batchUpdateEventStatus([
      { eventId: 'e1', status: 'approved' },
      { eventId: 'e2', status: 'approved' },
      { eventId: 'e3', status: 'approved' },
    ]);
    await flush();

    expect(recipients()).toEqual(['fan@example.com']);
    expect((mockSend.mock.calls[0][0] as { html: string }).html).toContain('粉絲乙');
  });

  it('a host who claimed the import is mailed as usual', async () => {
    addDoc('e1', { ...adminImport('已認領'), createdBy: 'fan-uid', createdByEmail: 'host@x.com' });

    await new EventService().updateEventStatus('e1', 'approved');
    await flush();

    expect(recipients()).toEqual(['host@x.com']);
  });
});

describe('sendEventApprovalEmails isAdminUser', () => {
  it('defaults to sending (existing callers unchanged)', async () => {
    await sendEventApprovalEmails(
      [{ id: 'e1', title: 't', createdBy: 'u1', createdByEmail: 'a@x.com' }],
      () => Promise.resolve(undefined)
    );
    expect(recipients()).toEqual(['a@x.com']);
  });

  it('skips groups whose submitter is an admin', async () => {
    await sendEventApprovalEmails(
      [
        { id: 'e1', title: 't1', createdBy: 'admin-uid', createdByEmail: 'admin@x.com' },
        { id: 'e2', title: 't2', createdBy: 'u1', createdByEmail: 'a@x.com' },
      ],
      () => Promise.resolve(undefined),
      uid => Promise.resolve(uid === 'admin-uid')
    );
    expect(recipients()).toEqual(['a@x.com']);
  });
});

describe('rejection mail skips admin submitters', () => {
  it('single review: rejecting an unclaimed import sends no mail', async () => {
    addDoc('e1', adminImport('匯入活動'));

    await new EventService().updateEventStatus('e1', 'rejected', '資訊不全');
    await flush();

    expect(docs.e1.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected' }));
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('batch review: only the fan gets the rejection mail', async () => {
    addDoc('e1', adminImport('匯入甲'));
    addDoc('e2', fanEvent('粉絲乙'));

    await new EventService().batchUpdateEventStatus([
      { eventId: 'e1', status: 'rejected', reason: 'r' },
      { eventId: 'e2', status: 'rejected', reason: 'r' },
    ]);
    await flush();

    expect(recipients()).toEqual(['fan@example.com']);
  });

  it('same email on an admin import and a non-admin event: only the non-admin event is mailed', async () => {
    addDoc('e1', adminImport('匯入甲'));
    addDoc('e2', { ...fanEvent('同信箱的投稿'), createdByEmail: 'admin@stellar.example' });

    await new EventService().batchUpdateEventStatus([
      { eventId: 'e1', status: 'rejected', reason: 'r' },
      { eventId: 'e2', status: 'rejected', reason: 'r' },
    ]);
    await flush();

    expect(recipients()).toEqual(['admin@stellar.example']);
    const html = (mockSend.mock.calls[0][0] as { html: string }).html;
    expect(html).toContain('同信箱的投稿');
    expect(html).not.toContain('匯入甲');
  });

  it('a failed role lookup does not stop the other rejection mails', async () => {
    addDoc('e1', { ...fanEvent('查不到角色'), createdBy: 'broken-uid', createdByEmail: 'b@x.com' });
    addDoc('e2', fanEvent('粉絲乙'));

    await new EventService().batchUpdateEventStatus([
      { eventId: 'e1', status: 'rejected', reason: 'r' },
      { eventId: 'e2', status: 'rejected', reason: 'r' },
    ]);
    await flush();

    expect(recipients().sort()).toEqual(['b@x.com', 'fan@example.com']);
  });

  it('a host who claimed the import still gets the rejection mail', async () => {
    addDoc('e1', { ...adminImport('已認領'), createdBy: 'fan-uid', createdByEmail: 'host@x.com' });

    await new EventService().updateEventStatus('e1', 'rejected', '資訊不全');
    await flush();

    expect(recipients()).toEqual(['host@x.com']);
  });
});
