import { Timestamp } from 'firebase-admin/firestore';
import {
  generatePreviewKey,
  isPreviewLinkPublished,
  isPreviewLinkValid,
  previewKeyMatches,
} from '../../src/utils/eventPreview';

const NOW = new Date('2027-01-10T00:00:00.000Z').getTime();
const ts = (iso: string) => Timestamp.fromDate(new Date(iso));
const KEY = generatePreviewKey();

const importEvent = (extra: Record<string, unknown> = {}) => ({
  source: 'import',
  status: 'pending' as const,
  createdBy: 'admin-uid',
  previewKey: KEY,
  datetime: { start: ts('2027-01-09T00:00:00.000Z'), end: ts('2027-01-20T00:00:00.000Z') },
  ...extra,
});

describe('generatePreviewKey', () => {
  it('is URL-safe, at least 128 bits, and different every time', () => {
    const keys = new Set(Array.from({ length: 50 }, generatePreviewKey));
    expect(keys.size).toBe(50);
    for (const key of keys) {
      expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
      // base64url: 6 bits per character
      expect(key.length * 6).toBeGreaterThanOrEqual(128);
      expect(encodeURIComponent(key)).toBe(key);
    }
  });
});

describe('previewKeyMatches', () => {
  it.each([
    ['same key', KEY, KEY, true],
    ['different key', KEY, generatePreviewKey(), false],
    ['prefix of the key', KEY, KEY.slice(0, -1), false],
    ['missing given key', KEY, undefined, false],
    ['empty given key', KEY, '', false],
    ['no stored key (old import)', undefined, KEY, false],
    ['non-string given key', KEY, ['a'], false],
  ])('%s → %s', (_label, stored, given, expected) => {
    expect(previewKeyMatches(stored, given)).toBe(expected);
  });
});

describe('isPreviewLinkValid', () => {
  it('valid: import, pending, admin-owned, key matches, not ended', () => {
    expect(isPreviewLinkValid(importEvent(), 'admin', KEY, NOW)).toBe(true);
  });

  it('still valid on the last moment (end == now)', () => {
    const event = importEvent({
      datetime: { start: ts('2027-01-01T00:00:00.000Z'), end: Timestamp.fromMillis(NOW) },
    });
    expect(isPreviewLinkValid(event, 'admin', KEY, NOW)).toBe(true);
  });

  it.each([
    ['wrong key', importEvent(), 'admin', 'wrong-key'],
    ['old key after regenerating', importEvent({ previewKey: generatePreviewKey() }), 'admin', KEY],
    ['no key in the URL', importEvent(), 'admin', undefined],
    ['old import without previewKey', importEvent({ previewKey: undefined }), 'admin', KEY],
    ['claimed (createdBy is not an admin)', importEvent({ createdBy: 'host-uid' }), 'user', KEY],
    ['createdBy user doc missing', importEvent(), undefined, KEY],
    ['already published', importEvent({ status: 'approved' }), 'admin', KEY],
    ['rejected', importEvent({ status: 'rejected' }), 'admin', KEY],
    [
      'ended',
      importEvent({
        datetime: { start: ts('2027-01-01T00:00:00.000Z'), end: ts('2027-01-09T23:59:59.000Z') },
      }),
      'admin',
      KEY,
    ],
    ['corrupted datetime', importEvent({ datetime: { start: 'x', end: 'y' } }), 'admin', KEY],
    ['not an import (submission)', importEvent({ source: 'submission' }), 'admin', KEY],
    ['not an import (source missing)', importEvent({ source: undefined }), 'admin', KEY],
  ])('invalid: %s', (_label, event, role, key) => {
    expect(isPreviewLinkValid(event as never, role, key, NOW)).toBe(false);
  });
});

describe('isPreviewLinkPublished', () => {
  it('approved with the right key → published', () => {
    expect(isPreviewLinkPublished(importEvent({ status: 'approved' }), KEY)).toBe(true);
  });

  it.each([
    ['approved but wrong key', importEvent({ status: 'approved' }), 'nope'],
    ['still pending', importEvent(), KEY],
    ['rejected', importEvent({ status: 'rejected' }), KEY],
  ])('%s → not published', (_label, event, key) => {
    expect(isPreviewLinkPublished(event, key)).toBe(false);
  });
});
