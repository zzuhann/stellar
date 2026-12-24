import { randomBytes, timingSafeEqual } from 'crypto';
import { CoffeeEvent } from '../models/types';
import { getInvalidEventDatetimeReason } from './eventSanitizer';

/** 32 random bytes (256 bits), base64url: URL-safe without escaping. */
export function generatePreviewKey(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time compare; a missing or wrong-length key is simply unequal. */
export function previewKeyMatches(stored: unknown, given: unknown): boolean {
  if (typeof stored !== 'string' || typeof given !== 'string' || !stored || !given) return false;
  const a = Buffer.from(stored, 'utf8');
  const b = Buffer.from(given, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

type PreviewCheckEvent = Pick<CoffeeEvent, 'status' | 'createdBy'> & {
  source?: unknown;
  previewKey?: unknown;
  datetime?: { start?: unknown; end?: unknown };
};

/** The event has not ended yet; a corrupted datetime counts as ended. */
function hasNotEnded(event: PreviewCheckEvent, nowMs: number): boolean {
  if (getInvalidEventDatetimeReason(event)) return false;
  const end = event.datetime!.end as { toMillis(): number };
  // Same rule as the public lists: an event is active while datetime.end >= now
  return end.toMillis() >= nowMs;
}

/**
 * "Preview link is valid": an imported, still-pending event that an admin created and still owns,
 * the key matches, and it has not ended. Callers pass the role of the createdBy user doc.
 */
export function isPreviewLinkValid(
  event: PreviewCheckEvent,
  createdByRole: string | undefined,
  key: unknown,
  nowMs: number = Date.now()
): boolean {
  return (
    event.source === 'import' &&
    event.status === 'pending' &&
    createdByRole === 'admin' &&
    previewKeyMatches(event.previewKey, key) &&
    hasNotEnded(event, nowMs)
  );
}

/**
 * Already published through this link: approved and the key matches. The event is public by then,
 * so the only thing this reveals is its slug; a wrong key still reads as invalid.
 */
export function isPreviewLinkPublished(event: PreviewCheckEvent, key: unknown): boolean {
  return event.status === 'approved' && previewKeyMatches(event.previewKey, key);
}
