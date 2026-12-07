import { eventSchemas } from '../../src/middleware/validation';
import {
  normalizeEventSource,
  stripEventSource,
  toPublicEvent,
  toPublicEvents,
  withNormalizedSource,
} from '../../src/utils/eventSanitizer';
import { CoffeeEvent } from '../../src/models/types';

const basePayload = {
  title: '測試活動',
  location: { name: '測試地點', coordinates: { lat: 25.03, lng: 121.56 } },
  datetime: {
    start: { _seconds: 1700000000, _nanoseconds: 0 },
    end: { _seconds: 1700003600, _nanoseconds: 0 },
  },
  artistIds: ['artist-1'],
  socialMedia: { instagram: 'foo' },
};

describe('eventSchemas.create source (TC-007)', () => {
  it.each([['foo'], ['IMPORT'], [null], ['']])('rejects source=%p', source => {
    const result = eventSchemas.create.safeParse({ ...basePayload, source });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].path).toEqual(['source']);
    }
  });

  it.each([[undefined], ['import'], ['submission']])('accepts source=%p', source => {
    const result = eventSchemas.create.safeParse({ ...basePayload, source });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).source).toBe(source);
    }
  });
});

describe('eventSchemas.update source (TC-009)', () => {
  it('does not fail on a stray source and strips it from the parsed output', () => {
    const result = eventSchemas.update.safeParse({ title: '新標題', source: 'import' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('source');
      expect(result.data.title).toBe('新標題');
    }
  });
});

describe('normalizeEventSource', () => {
  it.each([
    ['import', 'import'],
    ['submission', 'submission'],
    [undefined, 'submission'],
    [null, 'submission'],
    ['foo', 'submission'],
    ['IMPORT', 'submission'],
  ])('%p -> %s', (source, expected) => {
    expect(normalizeEventSource({ source })).toBe(expected);
  });

  it('withNormalizedSource returns a copy and leaves the input untouched', () => {
    const raw = { id: 'e1', title: 't' };
    const out = withNormalizedSource(raw);
    expect(out).toEqual({ id: 'e1', title: 't', source: 'submission' });
    expect(raw).not.toHaveProperty('source');
  });
});

describe('source stripping for public responses (TC-020)', () => {
  const raw = {
    id: 'e1',
    title: 't',
    source: 'import',
    createdByEmail: 'fan@example.com',
    createdBy: 'uid-1',
  } as unknown as CoffeeEvent;

  it('toPublicEvent removes both createdByEmail and source', () => {
    const out = toPublicEvent(raw);
    expect(out).not.toHaveProperty('createdByEmail');
    expect(out).not.toHaveProperty('source');
    expect(out).toMatchObject({ id: 'e1', title: 't', createdBy: 'uid-1' });
  });

  it('toPublicEvents removes both from every item', () => {
    const out = toPublicEvents([raw, { ...raw, id: 'e2', source: 'submission' } as CoffeeEvent]);
    expect(out).toHaveLength(2);
    for (const e of out) {
      expect(e).not.toHaveProperty('createdByEmail');
      expect(e).not.toHaveProperty('source');
    }
  });

  it('stripEventSource removes only source and keeps createdByEmail', () => {
    const out = stripEventSource(raw);
    expect(out).not.toHaveProperty('source');
    expect(out).toHaveProperty('createdByEmail', 'fan@example.com');
  });
});
