import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db, hasFirebaseConfig } from '../config/firebase';
import { CoffeeEvent } from '../models/types';
import { AppError } from '../utils/AppError';
import { cache } from '../utils/cache';
import {
  generatePreviewKey,
  isPreviewLinkPublished,
  isPreviewLinkValid,
} from '../utils/eventPreview';
import { withTimeoutAndRetry } from '../utils/firestoreTimeout';
import { sendHostPreviewActionNotification } from './emailService';
import { EventService } from './eventService';

export type PreviewResponse =
  | { state: 'valid'; event: Awaited<ReturnType<EventService['prepareEventForResponse']>> }
  | { state: 'published'; id: string; slug: string | null }
  | { state: 'invalid' };

// One error for every failed condition, so callers can't learn which one failed
const linkInvalid = () => new AppError(409, 'PREVIEW_LINK_INVALID', '預覽連結已失效');

/**
 * Host preview link for an imported event: read it, publish it (same as an admin approval), or
 * claim it (ownership moves to the host's Google account). Conditions live in isPreviewLinkValid.
 */
export class EventPreviewService {
  private eventService = new EventService();

  private get events() {
    if (!hasFirebaseConfig || !db) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Firebase 問題，請檢查環境變數');
    }
    return db.collection('coffeeEvents');
  }

  private async getCreatedByRole(createdBy: unknown): Promise<string | undefined> {
    if (typeof createdBy !== 'string' || !createdBy) return undefined;
    const user = await withTimeoutAndRetry(() => db!.collection('users').doc(createdBy).get());
    return user.exists ? (user.data()?.role as string | undefined) : undefined;
  }

  async getPreview(eventId: string, key: unknown): Promise<PreviewResponse> {
    // Never resolve by slug: the link carries the Firestore id
    const doc = await withTimeoutAndRetry(() => this.events.doc(eventId).get());
    if (!doc.exists) return { state: 'invalid' };

    const raw = { id: doc.id, ...doc.data() } as CoffeeEvent;

    if (isPreviewLinkPublished(raw, key)) {
      return { state: 'published', id: raw.id, slug: raw.slug ?? null };
    }

    const role = await this.getCreatedByRole(raw.createdBy);
    if (!isPreviewLinkValid(raw, role, key)) return { state: 'invalid' };

    // Same shaping as the public detail page (PII, source and previewKey stripped)
    return { state: 'valid', event: await this.eventService.prepareEventForResponse(raw) };
  }

  /**
   * Re-check the link inside a transaction so two clicks (or a claim racing a publish) can't both
   * win; `write` returns the update for the event doc. Returns the event as it was before.
   */
  private async inLinkTransaction(
    eventId: string,
    key: unknown,
    write: (event: CoffeeEvent) => Record<string, unknown>
  ): Promise<CoffeeEvent> {
    const docRef = this.events.doc(eventId);
    return db!.runTransaction(async tx => {
      const snap = await tx.get(docRef);
      if (!snap.exists) throw linkInvalid();
      const event = { id: snap.id, ...snap.data() } as CoffeeEvent;
      if (typeof event.createdBy !== 'string' || !event.createdBy) throw linkInvalid();

      const user = await tx.get(db!.collection('users').doc(event.createdBy));
      const role = user.exists ? (user.data()?.role as string | undefined) : undefined;
      if (!isPreviewLinkValid(event, role, key)) throw linkInvalid();

      tx.update(docRef, write(event));
      return event;
    });
  }

  /** Host publishes: pending → approved through the same path as an admin approval. */
  async publish(
    eventId: string,
    key: unknown
  ): Promise<{ state: 'published'; id: string; slug: string | null }> {
    const before = await this.inLinkTransaction(eventId, key, () =>
      this.eventService.buildStatusUpdate('approved')
    );

    // Artists, venue sync, caches and mails exactly like updateEventStatus. The submitter is
    // still an admin here, so no approval mail goes out.
    const updated = await this.eventService.finishStatusChange(eventId, before, 'approved');

    sendHostPreviewActionNotification({
      action: 'published',
      eventId,
      eventTitle: before.title,
    }).catch(err => console.error('[email] host preview publish notification error:', err));

    return { state: 'published', id: eventId, slug: updated.slug ?? before.slug ?? null };
  }

  /** Host claims: the event becomes theirs and stays pending. Caller checks the Google sign-in. */
  async claim(
    eventId: string,
    key: unknown,
    claimer: { uid: string; email: string }
  ): Promise<{ state: 'claimed'; id: string; slug: string | null }> {
    const before = await this.inLinkTransaction(eventId, key, () => ({
      createdBy: claimer.uid,
      createdByEmail: claimer.email || FieldValue.delete(),
      updatedAt: Timestamp.now(),
    }));

    cache.delete(`event:${eventId}`);
    if (before.slug) cache.delete(`event:${before.slug}`);
    cache.clearPattern('admin:events:');

    sendHostPreviewActionNotification({
      action: 'claimed',
      eventId,
      eventTitle: before.title,
      claimerEmail: claimer.email,
    }).catch(err => console.error('[email] host preview claim notification error:', err));

    return { state: 'claimed', id: eventId, slug: before.slug ?? null };
  }

  /** Admin: issue a new previewKey; the old link stops working at once. Imports only. */
  async regenerateKey(eventId: string): Promise<{ id: string; previewKey: string }> {
    const docRef = this.events.doc(eventId);
    const doc = await withTimeoutAndRetry(() => docRef.get());
    if (!doc.exists) throw new AppError(404, 'EVENT_NOT_FOUND', '活動不存在');
    if ((doc.data() as CoffeeEvent).source !== 'import') {
      throw new AppError(409, 'PREVIEW_KEY_NOT_IMPORT', '只有匯入的活動有預覽連結');
    }

    const previewKey = generatePreviewKey();
    await withTimeoutAndRetry(() => docRef.update({ previewKey }));

    const slug = (doc.data() as CoffeeEvent).slug;
    cache.delete(`event:${eventId}`);
    if (slug) cache.delete(`event:${slug}`);
    cache.clearPattern('admin:events:');

    return { id: eventId, previewKey };
  }
}
