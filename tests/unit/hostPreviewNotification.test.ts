// Mail content of the admin notification when a host publishes, claims or deletes an import.
// Real emailService; only Resend is mocked.

const mockSend = jest.fn();

jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

type Email = typeof import('../../src/services/emailService');

const load = (env: { key?: string; notify?: string }): Email => {
  jest.resetModules();
  if (env.key) process.env.RESEND_API_KEY = env.key;
  else delete process.env.RESEND_API_KEY;
  if (env.notify) process.env.ADMIN_NOTIFY_EMAIL = env.notify;
  else delete process.env.ADMIN_NOTIFY_EMAIL;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../src/services/emailService');
};

const sent = () => mockSend.mock.calls[0][0] as { to: string; subject: string; html: string };

const originalEnv = { ...process.env };

beforeEach(() => {
  mockSend.mockReset().mockResolvedValue({ data: { id: 'x' }, error: null });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
});

describe('sendHostPreviewActionNotification deleted', () => {
  it('mails admins: subject, escaped title and deleter, event id, no admin link', async () => {
    const email = load({ key: 'test-key', notify: 'admins@stellar.example' });

    await email.sendHostPreviewActionNotification({
      action: 'deleted',
      eventId: 'imp1',
      eventTitle: '<b>生咖</b>',
      claimerEmail: 'host@example.com',
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    const mail = sent();
    expect(mail.to).toBe('admins@stellar.example');
    expect(mail.subject).toBe('[STELLAR] 主辦已刪除匯入的活動');
    expect(mail.html).toContain(
      '主辦刪除了認領的匯入活動：<strong>&lt;b&gt;生咖&lt;/b&gt;</strong>'
    );
    expect(mail.html).toContain('刪除人：host@example.com');
    expect(mail.html).toContain('活動 ID：imp1');
    expect(mail.html).not.toContain('前往後台');
    expect(mail.html).not.toContain('<b>生咖');
  });

  it('claimed mail keeps its admin link', async () => {
    const email = load({ key: 'test-key', notify: 'admins@stellar.example' });

    await email.sendHostPreviewActionNotification({
      action: 'claimed',
      eventId: 'imp1',
      eventTitle: '生咖',
      claimerEmail: 'host@example.com',
    });

    expect(sent().subject).toBe('[STELLAR] 主辦已認領匯入的活動');
    expect(sent().html).toContain('前往後台');
  });

  it.each([
    ['no Resend key', { notify: 'admins@stellar.example' }],
    ['no admin address', { key: 'test-key' }],
  ])('%s → skipped', async (_label, env) => {
    const email = load(env);

    await email.sendHostPreviewActionNotification({
      action: 'deleted',
      eventId: 'imp1',
      eventTitle: '生咖',
    });

    expect(mockSend).not.toHaveBeenCalled();
  });
});
