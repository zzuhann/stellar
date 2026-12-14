import { Timestamp } from 'firebase-admin/firestore';
import { CoffeeEvent, EventSource } from '../models/types';

/** Fields that never leave the server in a public or owner response. */
export type PrivateEventField = 'createdByEmail' | 'source' | 'previewKey';

/**
 * Strip internal-only fields before an event is serialized into a public API response.
 * - createdByEmail: submitter PII, only used internally (approval/rejection notification emails)
 * - source: operational field (import vs submission), only admin endpoints expose it
 * - previewKey: secret of the host preview link, only admin endpoints expose it
 */
export function toPublicEvent<T extends CoffeeEvent>(event: T): Omit<T, PrivateEventField> {
  const {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    createdByEmail: _createdByEmail,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    source: _source,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    previewKey: _previewKey,
    ...publicEvent
  } = event;
  return publicEvent;
}

export function toPublicEvents<T extends CoffeeEvent>(events: T[]): Omit<T, PrivateEventField>[] {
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

/**
 * Convert datetime.start/end from Firestore Timestamp to ISO 8601 strings for API responses.
 * Only applied to the GET /events list response, to match /events/map-data's existing format
 * (see eventService.getMapData). Does not touch Firestore-stored data, and is not wired into
 * toPublicEvent(s) so it doesn't change the response shape of other endpoints (detail, search,
 * trending, favorites) that still return raw Timestamp objects.
 */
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

/**
 * Check whether an event's datetime is usable (not corrupted).
 * Corrupted data only reaches Firestore via manual/external writes — the normal
 * submit path validates datetime with Zod before writing — but when it happens,
 * callers must drop the event rather than crash the whole list (see eventService's
 * getApprovedActiveEventsBase, which reads Timestamp.toMillis() right after this).
 *
 * Returns a human-readable reason string if invalid, or null if the datetime is usable.
 */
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

/**
 * Drop events whose datetime is corrupted, logging each skipped id, so one bad
 * Firestore doc can't make a whole list throw on Timestamp.toMillis().
 * Use on any raw coffeeEvents read before touching datetime.
 */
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
