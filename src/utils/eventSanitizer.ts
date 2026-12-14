import { Timestamp } from 'firebase-admin/firestore';
import { CoffeeEvent, EventSource } from '../models/types';

/** Strip createdByEmail (submitter PII) and source (admin-only) from public responses */
export function toPublicEvent<T extends CoffeeEvent>(
  event: T
): Omit<T, 'createdByEmail' | 'source'> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { createdByEmail: _createdByEmail, source: _source, ...publicEvent } = event;
  return publicEvent;
}

export function toPublicEvents<T extends CoffeeEvent>(
  events: T[]
): Omit<T, 'createdByEmail' | 'source'>[] {
  return events.map(toPublicEvent);
}

/** Anything other than 'import' (missing, null, invalid) counts as 'submission'. */
export function normalizeEventSource(event: object): EventSource {
  return (event as { source?: unknown }).source === 'import' ? 'import' : 'submission';
}

/** Returns a copy with `source` normalized; never mutates the input (it may be a cached object). */
export function withNormalizedSource<T extends object>(
  event: T
): Omit<T, 'source'> & { source: EventSource } {
  return { ...event, source: normalizeEventSource(event) };
}

type WithIsoDatetime<T extends { datetime: { start: Timestamp; end: Timestamp } }> = Omit<
  T,
  'datetime'
> & { datetime: { start: string; end: string } };

/** Timestamps to ISO strings, only for GET /events (matches /events/map-data); other endpoints still return raw Timestamps */
export function serializeEventDatetime<
  T extends { datetime: { start: Timestamp; end: Timestamp } },
>(event: T): WithIsoDatetime<T> {
  return {
    ...event,
    datetime: {
      start: event.datetime.start.toDate().toISOString(),
      end: event.datetime.end.toDate().toISOString(),
    },
  };
}

export function serializeEventsDatetime<
  T extends { datetime: { start: Timestamp; end: Timestamp } },
>(events: T[]): WithIsoDatetime<T>[] {
  return events.map(serializeEventDatetime);
}

/** Null when the datetime is usable, else a reason string. Corrupted docs only come from manual writes; callers must drop them rather than throw. */
export function getInvalidEventDatetimeReason(event: {
  datetime?: { start?: unknown; end?: unknown };
}): string | null {
  const { start, end } = event.datetime ?? {};

  for (const [field, value] of [
    ['datetime.start', start],
    ['datetime.end', end],
  ] as const) {
    if (!value || typeof (value as Timestamp).toDate !== 'function') {
      return `${field} is missing or not a Firestore Timestamp`;
    }
    if (isNaN((value as Timestamp).toDate().getTime())) {
      return `${field} produced an Invalid Date`;
    }
    // Callers sort/filter with toMillis(), so it must exist too.
    if (typeof (value as Timestamp).toMillis !== 'function') {
      return `${field} has no toMillis()`;
    }
  }

  return null;
}

/** Drop (and log) events with corrupted datetime so one bad doc can't make a list throw; use on any raw coffeeEvents read */
export function filterOutCorruptedDatetime<
  T extends { id: string; datetime?: { start?: unknown; end?: unknown } },
>(events: T[]): T[] {
  return events.filter(event => {
    const invalidReason = getInvalidEventDatetimeReason(event);
    if (invalidReason) {
      console.error(
        `[events] skipping event ${event.id} with corrupted datetime: ${invalidReason}`
      );
      return false;
    }
    return true;
  });
}
