import { db, hasFirebaseConfig } from '../config/firebase';
import { withTimeoutAndRetry } from '../utils/firestoreTimeout';
import {
  CoffeeEvent,
  CoffeeEventWithFavorite,
  CreateEventData,
  UpdateEventData,
  EventFilterParams,
  EventsResponse,
  EventsResponseWithFavorite,
  MapDataParams,
  MapDataResponse,
  ReservationEventItem,
  UserSubmissionsEventsListResponse,
} from '../models/types';
import { UserService } from './userService';
import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { syncEventVenue } from './eventVenueSync';
import { cache } from '../utils/cache';
import { generateEventSlug } from '../utils/eventSlug';
import {
  toPublicEvent,
  toPublicEvents,
  withNormalizedSource,
  serializeEventDatetime,
  serializeEventsDatetime,
  filterOutCorruptedDatetime,
} from '../utils/eventSanitizer';
import {
  sendEventApprovalEmails,
  sendEventSubmissionNotification,
  sendEventRejectionEmails,
} from './emailService';
import { paginateMySubmissions } from '../utils/paginateMySubmissions';
import { AppError } from '../utils/AppError';

type SearchableEvent = Pick<CoffeeEvent, 'title' | 'artists' | 'description' | 'location'>;

function filterBySearchAndRegion<E extends SearchableEvent>(
  events: E[],
  search?: string,
  region?: string
): E[] {
  let result = events;
  if (search) {
    const searchTerm = search.toLowerCase();
    result = result.filter(
      event =>
        event.title.toLowerCase().includes(searchTerm) ||
        event.artists.some(artist => artist.name.toLowerCase().includes(searchTerm)) ||
        (event.description && event.description.toLowerCase().includes(searchTerm)) ||
        event.location.address.toLowerCase().includes(searchTerm)
    );
  }
  if (region) {
    const regionTerm = region.toLowerCase();
    result = result.filter(event => event.location.address.toLowerCase().includes(regionTerm));
  }
  return result;
}

export class EventService {
  private collection = hasFirebaseConfig && db ? db.collection('coffeeEvents') : null;
  private userService = new UserService();

  // Approved, not-ended events with corrupted datetimes dropped and submitter email and source stripped.
  // Cached 24h with a lock; expiry is re-checked on every read so callers never see ended events.
  async getApprovedActiveEventsBase(): Promise<Omit<CoffeeEvent, 'createdByEmail' | 'source'>[]> {
    this.checkFirebaseConfig();

    const events = await cache.getWithLock(
      'events:approved:active',
      async () => {
        const snapshot = await withTimeoutAndRetry(() =>
          this.collection.where('status', '==', 'approved').get()
        );

        const now = Date.now();
        const events = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }) as CoffeeEvent);
        // Strip PII before caching so no reader of this shared layer can leak it.
        return toPublicEvents(
          // Corrupted-datetime logging fires once per cache refresh, not per hit.
          filterOutCorruptedDatetime(events).filter(event => event.datetime.end.toMillis() >= now)
        );
      },
      1440 // 24 小時 TTL
    );

    // Also returns a fresh array, so callers may sort it without touching the cache.
    const now = Date.now();
    return events.filter(event => event.datetime.end.toMillis() >= now);
  }

  private checkFirebaseConfig() {
    if (!hasFirebaseConfig || !this.collection) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Firebase 問題，請檢查環境變數');
    }
  }

  private parseDateTime(
    dateValue: Date | string | { _seconds: number; _nanoseconds: number }
  ): Timestamp {
    if (dateValue && typeof dateValue === 'object' && '_seconds' in dateValue) {
      return Timestamp.fromMillis(
        dateValue._seconds * 1000 + Math.floor(dateValue._nanoseconds / 1000000)
      );
    }
    if (dateValue instanceof Date) {
      return Timestamp.fromDate(dateValue);
    }
    if (typeof dateValue === 'string') {
      return Timestamp.fromDate(new Date(dateValue));
    }
    if (typeof dateValue === 'number') {
      return Timestamp.fromMillis(dateValue);
    }
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid date value', 'datetime');
  }

  private invalidateEventLists(): void {
    cache.clearPattern('events:');
    cache.clearPattern('map-data:');
    cache.clearPattern('admin:events:');
  }

  private invalidateEventKeys(eventId: string, slug?: string): void {
    cache.delete(`event:${eventId}`);
    if (slug) cache.delete(`event:${slug}`);
  }

  private invalidateEvent(eventId: string, slug?: string): void {
    this.invalidateEventLists();
    this.invalidateEventKeys(eventId, slug);
  }

  // activeEventIds changes shift the artist base list and the top-artists ranking
  private invalidateArtistAggregates(): void {
    cache.delete('artists:approved');
    cache.clearPattern('artists:top:');
  }

  async getPendingEvents(): Promise<CoffeeEvent[]> {
    this.checkFirebaseConfig();
    // pending 狀態不快取，因為需要即時性
    const snapshot = await withTimeoutAndRetry(() =>
      this.collection.where('status', '==', 'pending').orderBy('createdAt', 'desc').get()
    );

    return snapshot.docs.map(doc =>
      withNormalizedSource({ id: doc.id, ...doc.data() } as CoffeeEvent)
    );
  }

  async getEventsWithFilters(
    filters: EventFilterParams,
    userId?: string
  ): Promise<EventsResponse | EventsResponseWithFavorite> {
    this.checkFirebaseConfig();

    const page = filters.page || 1;
    const limit = Math.min(filters.limit || 50, 100); // 最大限制100筆
    const skip = (page - 1) * limit;

    let events: CoffeeEvent[];

    if (filters.createdBy) {
      const query = this.collection.where('createdBy', '==', filters.createdBy);
      const snapshot = await withTimeoutAndRetry(() => query.get());
      events = filterOutCorruptedDatetime(
        snapshot.docs.map(
          doc =>
            ({
              id: doc.id,
              ...doc.data(),
            }) as CoffeeEvent
        )
      );

      if (filters.status) {
        events = events.filter(event => event.status === filters.status);
      }
    } else if (!filters.status || filters.status === 'approved') {
      // 使用分層快取的基礎資料（所有請求共用，防止雪崩）
      events = await this.getApprovedActiveEventsBase();
    } else {
      const snapshot = await withTimeoutAndRetry(() =>
        this.collection.where('status', '==', filters.status).get()
      );
      events = filterOutCorruptedDatetime(
        snapshot.docs.map(
          doc =>
            ({
              id: doc.id,
              ...doc.data(),
            }) as CoffeeEvent
        )
      );
    }

    events = filterBySearchAndRegion(events, filters.search, filters.region);

    if (filters.artistId) {
      events = events.filter(event => event.artists.some(artist => artist.id === filters.artistId));
    }

    if (filters.startTimeFrom || filters.startTimeTo) {
      events = events.filter(event => {
        const eventStartTime = event.datetime.start.toMillis();
        const eventEndTime = event.datetime.end.toMillis();

        if (filters.startTimeFrom && !filters.startTimeTo) {
          const fromTime = new Date(filters.startTimeFrom).getTime();
          return eventEndTime >= fromTime; // 活動結束時間 >= 查詢開始時間
        }

        if (filters.startTimeTo && !filters.startTimeFrom) {
          const toTime = new Date(filters.startTimeTo).getTime();
          return eventStartTime <= toTime; // 活動開始時間 <= 查詢結束時間
        }

        if (filters.startTimeFrom && filters.startTimeTo) {
          const fromTime = new Date(filters.startTimeFrom).getTime();
          const toTime = new Date(filters.startTimeTo).getTime();

          // 兩個時間區間重疊的條件：
          // 活動開始時間 <= 查詢結束時間 AND 活動結束時間 >= 查詢開始時間
          return eventStartTime <= toTime && eventEndTime >= fromTime;
        }

        return true;
      });
    }

    // 重新計算總數（因為加了藝人篩選）
    const filteredTotal = events.length;
    const filteredTotalPages = Math.ceil(filteredTotal / limit);

    const sortedEvents = this.sortEvents(events, filters.sortBy, filters.sortOrder);

    // 分頁處理；datetime 序列化為 ISO 字串，統一 GET /events 與 /events/map-data 的回應格式
    const finalPaginatedEvents = serializeEventsDatetime(
      toPublicEvents(sortedEvents.slice(skip, skip + limit))
    );

    let eventsOut: Array<(typeof finalPaginatedEvents)[number] & { isFavorited?: boolean }> =
      finalPaginatedEvents;
    if (userId) {
      const favoritedEventIds = await this.userService.checkFavoritesBatch(
        userId,
        finalPaginatedEvents.map(e => e.id)
      );
      eventsOut = finalPaginatedEvents.map(event => ({
        ...event,
        isFavorited: favoritedEventIds.has(event.id),
      }));
    }

    return {
      events: eventsOut,
      pagination: {
        page,
        limit,
        total: filteredTotal,
        totalPages: filteredTotalPages,
      },
      filters: {
        search: filters.search,
        artistId: filters.artistId,
        status: filters.status,
        region: filters.region,
      },
    };
  }

  async getMapData(params: MapDataParams, userId?: string): Promise<MapDataResponse> {
    this.checkFirebaseConfig();

    const status = params.status || 'active';

    // 使用分層快取的基礎資料（所有請求共用，防止雪崩）
    // 基礎資料已經篩選過 approved 且未過期的活動
    let events = await this.getApprovedActiveEventsBase();

    const now = Date.now();

    if (status !== 'all') {
      events = events.filter(event => {
        const startTime = event.datetime.start.toMillis();
        const endTime = event.datetime.end.toMillis();

        switch (status) {
          case 'active':
            return startTime <= now && endTime >= now;
          case 'upcoming':
            return startTime > now;
          default:
            return true;
        }
      });
    }

    if (params.artistId) {
      events = events.filter(event => event.artists.some(artist => artist.id === params.artistId));
    }

    events = filterBySearchAndRegion(events, params.search, params.region);

    let viewBounds: { minLat: number; maxLat: number; minLng: number; maxLng: number } | null =
      null;

    if (params.bounds) {
      const [lat1, lng1, lat2, lng2] = params.bounds.split(',').map(Number);
      viewBounds = {
        minLat: Math.min(lat1, lat2),
        maxLat: Math.max(lat1, lat2),
        minLng: Math.min(lng1, lng2),
        maxLng: Math.max(lng1, lng2),
      };
    }

    if (viewBounds) {
      events = events.filter(event => {
        if (!event.location?.coordinates?.lat || !event.location?.coordinates?.lng) {
          console.warn(`Event ${event.id} missing coordinates:`, event.location);
          return false; // 排除缺少座標的活動
        }

        const lat = event.location.coordinates.lat;
        const lng = event.location.coordinates.lng;
        return (
          lat >= viewBounds.minLat &&
          lat <= viewBounds.maxLat &&
          lng >= viewBounds.minLng &&
          lng <= viewBounds.maxLng
        );
      });
    }

    const filteredEvents = events
      .filter(event => {
        return event.location?.coordinates?.lat && event.location?.coordinates?.lng;
      })
      .sort((a, b) => {
        return a.datetime.start.toMillis() - b.datetime.start.toMillis();
      });

    let favoritedEventIds = new Set<string>();
    if (userId) {
      const eventIds = filteredEvents.map(e => e.id);
      favoritedEventIds = await this.userService.checkFavoritesBatch(userId, eventIds);
    }

    const mapEvents = filteredEvents.map(event => {
      return {
        ...serializeEventDatetime({
          id: event.id,
          slug: event.slug ?? null,
          title: event.title,
          mainImage: event.mainImage,
          location: event.location, // 完整的 location 物件
          datetime: event.datetime,
          ...(event.untilGone && { untilGone: true }),
        }),
        isFavorited: favoritedEventIds.has(event.id),
      };
    });

    const result = {
      events: mapEvents,
      total: mapEvents.length,
    };

    // 不需要額外快取，因為基礎資料已經使用 getWithLock 快取
    return result;
  }

  // Backfill artist slugs for events that predate slug storage
  private async backfillArtistSlugs(event: CoffeeEvent): Promise<CoffeeEvent> {
    if (!db) return event;

    const needsBackfill = event.artists.some(a => !a.slug);
    if (!needsBackfill) return event;

    const artistIds = event.artists.filter(a => !a.slug).map(a => a.id);
    const artistDocs = await Promise.all(
      artistIds.map(id => withTimeoutAndRetry(() => db!.collection('artists').doc(id).get()))
    );

    const slugMap = new Map<string, string>();
    artistDocs.forEach(doc => {
      if (doc.exists) {
        const slug = doc.data()?.slug as string | undefined;
        if (slug) slugMap.set(doc.id, slug);
      }
    });

    if (slugMap.size === 0) return event;

    return {
      ...event,
      artists: event.artists.map(a =>
        a.slug || !slugMap.has(a.id) ? a : { ...a, slug: slugMap.get(a.id) }
      ),
    };
  }

  private async prepareEventForResponse(
    rawEvent: CoffeeEvent,
    userId?: string
  ): Promise<CoffeeEvent | CoffeeEventWithFavorite> {
    const event = toPublicEvent(rawEvent);
    const eventWithSlugs = await this.backfillArtistSlugs(event);
    const venueId = eventWithSlugs.location.venueId;
    let eventWithVenueStatus = eventWithSlugs;

    if (venueId) {
      try {
        const venueDoc = await withTimeoutAndRetry(() =>
          db!.collection('venues').doc(venueId).get()
        );
        eventWithVenueStatus = {
          ...eventWithSlugs,
          location: {
            ...eventWithSlugs.location,
            venueActive: venueDoc.exists && venueDoc.data()?.status === 'active',
          },
        };
      } catch (error) {
        console.warn(`[events] failed to resolve venue status for ${venueId}`, error);
        eventWithVenueStatus = {
          ...eventWithSlugs,
          location: { ...eventWithSlugs.location, venueActive: false },
        };
      }
    }

    if (!userId) return eventWithVenueStatus;

    const isFavorited = await this.userService.isFavorited(userId, event.id);
    return { ...eventWithVenueStatus, isFavorited };
  }

  async getEventById(
    eventId: string,
    userId?: string,
    userRole?: string
  ): Promise<CoffeeEvent | CoffeeEventWithFavorite | null> {
    this.checkFirebaseConfig();

    const isAllowed = (rawEvent: CoffeeEvent): boolean => {
      if (rawEvent.status === 'approved') return true;
      if (!userId) return false;
      return userRole === 'admin' || rawEvent.createdBy === userId;
    };

    const cacheKey = `event:${eventId}`;
    const cacheVersion = cache.version();
    const cachedResult = cache.get<CoffeeEvent | null>(cacheKey);

    if (cachedResult) {
      if (!isAllowed(cachedResult)) return null;
      return this.prepareEventForResponse(cachedResult, userId);
    }

    const doc = await withTimeoutAndRetry(() => this.collection.doc(eventId).get());

    if (doc.exists) {
      const rawEvent = { id: doc.id, ...doc.data() } as CoffeeEvent;
      if (!isAllowed(rawEvent)) return null;
      cache.set(cacheKey, rawEvent, 1440, cacheVersion);
      return this.prepareEventForResponse(rawEvent, userId);
    }

    const slugSnapshot = await withTimeoutAndRetry(() =>
      this.collection.where('slug', '==', eventId).limit(1).get()
    );

    if (slugSnapshot.empty) {
      return null;
    }

    const slugDoc = slugSnapshot.docs[0];
    const rawEvent = { id: slugDoc.id, ...slugDoc.data() } as CoffeeEvent;

    if (!isAllowed(rawEvent)) return null;

    cache.set(`event:${rawEvent.id}`, rawEvent, 1440, cacheVersion);
    cache.set(cacheKey, rawEvent, 1440, cacheVersion);

    return this.prepareEventForResponse(rawEvent, userId);
  }

  async createEvent(
    eventData: CreateEventData,
    userId: string,
    userEmail: string,
    userRole: string = 'user' // fail-closed: a caller that forgets the role is never admin
  ): Promise<CoffeeEvent> {
    this.checkFirebaseConfig();

    if (!db) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Firebase 問題，請檢查環境變數');
    }

    // Reject before any Firestore read/write or notification
    if (eventData.source === 'import' && userRole !== 'admin') {
      throw new AppError(403, 'EVENT_SOURCE_FORBIDDEN', '只有管理員可以建立匯入來源的活動');
    }

    const artistDocs = await Promise.all(
      eventData.artistIds.map((artistId: string) =>
        withTimeoutAndRetry(() => db.collection('artists').doc(artistId).get())
      )
    );

    const artists: Array<{ id: string; name: string; slug?: string; profileImage?: string }> = [];
    const artistSlugsOrFallbacks: string[] = [];

    for (let i = 0; i < artistDocs.length; i++) {
      const artistDoc = artistDocs[i];
      const artistId = eventData.artistIds[i];

      if (!artistDoc.exists || artistDoc.data()?.status !== 'approved') {
        throw new AppError(400, 'VALIDATION_ERROR', '此藝人不存在或未通過審核', 'artistIds');
      }

      const artistData = artistDoc.data();
      const artistSlug = artistData?.slug as string | undefined;
      artists.push({
        id: artistId,
        name: artistData?.stageName || '',
        ...(artistSlug && { slug: artistSlug }),
        profileImage: artistData?.profileImage || undefined,
      });
      artistSlugsOrFallbacks.push(artistSlug || artistId.substring(0, 6).toLowerCase());
    }

    if (!eventData.location?.coordinates?.lat || !eventData.location?.coordinates?.lng) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        '活動地點必須包含有效的座標資料',
        'location.coordinates'
      );
    }

    const now = Timestamp.now();
    const startTimestamp = this.parseDateTime(eventData.datetime.start);

    const docRef = this.collection.doc();
    const slug = generateEventSlug(artistSlugsOrFallbacks, startTimestamp, docRef.id);

    const newEvent = {
      slug,
      artists: artists,
      title: eventData.title,
      description: eventData.description,
      location: eventData.location,
      datetime: {
        start: startTimestamp,
        end: this.parseDateTime(eventData.datetime.end),
      },
      socialMedia: eventData.socialMedia || {},
      ...(eventData.mainImage && { mainImage: eventData.mainImage }),
      detailImage: eventData.detailImage || [],
      ...(eventData.reservation &&
        (eventData.reservation.url || eventData.reservation.startAt) && {
          reservation: {
            ...(eventData.reservation.url && { url: eventData.reservation.url }),
            ...(eventData.reservation.startAt && {
              startAt: this.parseDateTime(eventData.reservation.startAt),
            }),
          },
        }),
      ...(eventData.untilGone && { untilGone: true }),
      source: eventData.source ?? ('submission' as const),
      status: 'pending' as const,
      createdBy: userId,
      createdByEmail: userEmail || undefined,
      createdAt: now,
      updatedAt: now,
    };

    await withTimeoutAndRetry(() => docRef.set(newEvent));

    this.invalidateEventLists();
    eventData.artistIds.forEach((artistId: string) => {
      cache.delete(`artist:${artistId}:eventCount`);
    });
    cache.clearPattern('artists:stats:');

    sendEventSubmissionNotification(userEmail || undefined, eventData.title).catch(err => {
      console.error('[email] event submission notification error:', err);
    });

    return {
      id: docRef.id,
      ...newEvent,
    };
  }

  async updateEvent(
    eventId: string,
    updateData: UpdateEventData,
    userId: string,
    userRole: string
  ): Promise<Omit<CoffeeEvent, 'createdByEmail' | 'source'>> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(eventId);
    const doc = await withTimeoutAndRetry(() => docRef.get());

    if (!doc.exists) {
      throw new AppError(404, 'EVENT_NOT_FOUND', '活動不存在');
    }

    const eventData = doc.data() as CoffeeEvent;

    if (userRole !== 'admin' && eventData?.createdBy !== userId) {
      throw new AppError(403, 'EVENT_EDIT_FORBIDDEN', '權限不足');
    }

    const updates: Record<string, unknown> = {
      updatedAt: Timestamp.now(),
    };

    if (updateData.title !== undefined) updates.title = updateData.title;
    if (updateData.description !== undefined) updates.description = updateData.description;
    if (updateData.location !== undefined) {
      if (!updateData.location?.coordinates?.lat || !updateData.location?.coordinates?.lng) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          '活動地點必須包含有效的座標資料',
          'location.coordinates'
        );
      }
      updates.location = updateData.location;
    }
    if (updateData.socialMedia !== undefined) updates.socialMedia = updateData.socialMedia;
    if (updateData.mainImage !== undefined) updates.mainImage = updateData.mainImage;
    if (updateData.detailImage !== undefined) updates.detailImage = updateData.detailImage;
    if (updateData.reservation !== undefined) {
      const reservation = updateData.reservation;
      const hasReservation = reservation && (reservation.url || reservation.startAt);

      updates.reservation = hasReservation
        ? {
            ...(reservation!.url && { url: reservation!.url }),
            ...(reservation!.startAt && { startAt: this.parseDateTime(reservation!.startAt) }),
          }
        : FieldValue.delete();
    }

    if (updateData.untilGone !== undefined) {
      updates.untilGone = updateData.untilGone ? true : FieldValue.delete();
    }

    if (updateData.datetime) {
      updates.datetime = {
        start: this.parseDateTime(updateData.datetime.start),
        end: this.parseDateTime(updateData.datetime.end),
      };
    }

    await syncEventVenue(eventId, updates);

    this.invalidateEvent(eventId, eventData.slug);
    // Favorites responses embed full event docs (dates, untilGone)
    cache.clearPattern('favorites:');
    // Top artists counts approved, not-ended events, so only a date change on one can shift it.
    if (updateData.datetime && eventData.status === 'approved') cache.clearPattern('artists:top:');

    if (eventData?.artists && Array.isArray(eventData.artists)) {
      eventData.artists.forEach((artist: { id: string }) => {
        cache.delete(`artist:${artist.id}:eventCount`);
      });
      cache.clearPattern('artists:stats:');
    }

    const updatedDoc = await withTimeoutAndRetry(() => docRef.get());
    return toPublicEvent({
      id: updatedDoc.id,
      ...updatedDoc.data(),
    } as CoffeeEvent);
  }

  async updateEventStatus(
    eventId: string,
    status: 'approved' | 'rejected',
    reason?: string
  ): Promise<CoffeeEvent> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(eventId);
    const doc = await withTimeoutAndRetry(() => docRef.get());

    if (!doc.exists) {
      throw new AppError(404, 'EVENT_NOT_FOUND', '活動不存在');
    }

    const existingData = doc.data() as CoffeeEvent;

    const updateData: Record<string, unknown> = {
      status,
      updatedAt: Timestamp.now(),
    };

    // 如果是 rejected 且有提供 reason，則加入 rejectedReason
    if (status === 'rejected' && reason) {
      updateData.rejectedReason = reason;
    } else if (status === 'approved') {
      updateData.rejectedReason = null;
    }

    await withTimeoutAndRetry(() => docRef.update(updateData));

    // 狀態一旦成功寫入，立即清除收藏快取，不受後續 artists/venue 同步流程成功與否影響
    // Clear favorite cache since isFavorited caches the event's approval status
    cache.clearPattern('favorite');

    // Status is persisted; send before artist/venue sync or re-read can throw
    if (status === 'rejected' && existingData.createdByEmail) {
      this.sendRejectionEmailAsync([{ ...existingData, id: eventId, reason: reason ?? '' }]);
    }

    // 更新相關 artists 的 activeEventIds（只有 approved 時才加入）
    if (status === 'approved' && existingData.artists && Array.isArray(existingData.artists)) {
      await this.updateArtistsActiveEventIds(
        existingData.artists.map((a: { id: string }) => a.id),
        eventId
      );
    }

    // 更新 venue 的 eventRefs + eventCount，並回填 event 的 location.venueId
    if (status === 'approved' && existingData.location?.placeId) {
      await syncEventVenue(eventId);
    }

    this.invalidateEvent(eventId, existingData.slug);
    this.invalidateArtistAggregates();

    const updatedDoc = await withTimeoutAndRetry(() => docRef.get());
    const updatedEvent = {
      id: updatedDoc.id,
      ...updatedDoc.data(),
    } as CoffeeEvent;

    if (status === 'approved' && existingData.createdByEmail) {
      this.sendApprovalEmailAsync([{ ...existingData, id: eventId }]);
    }

    return updatedEvent;
  }

  async batchUpdateEventStatus(
    updates: Array<{
      eventId: string;
      status: 'approved' | 'rejected';
      reason?: string;
    }>
  ): Promise<CoffeeEvent[]> {
    this.checkFirebaseConfig();

    if (updates.length === 0) {
      return [];
    }

    if (!db) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Firebase 問題，請檢查環境變數');
    }

    const eventDocs = await Promise.all(
      updates.map(update => withTimeoutAndRetry(() => this.collection.doc(update.eventId).get()))
    );

    const missingEvents = eventDocs
      .map((doc, index) => (!doc.exists ? updates[index].eventId : null))
      .filter((id): id is string => id !== null);

    if (missingEvents.length > 0) {
      throw new AppError(404, 'EVENT_NOT_FOUND', `活動不存在: ${missingEvents.join(', ')}`);
    }

    const eventBatch = db.batch();
    const approvedEvents: Array<{ eventId: string; artistIds: string[] }> = [];
    const approvedVenueLinks: Array<{ eventId: string; placeId: string }> = [];
    const approvedEventsForEmail: CoffeeEvent[] = [];
    const rejectedEventsForEmail: Array<CoffeeEvent & { reason: string }> = [];

    for (let i = 0; i < updates.length; i++) {
      const update = updates[i];
      const doc = eventDocs[i];
      const existingData = doc.data() as CoffeeEvent;
      const docRef = this.collection.doc(update.eventId);

      const updateData: Record<string, unknown> = {
        status: update.status,
        updatedAt: Timestamp.now(),
      };

      // Collected for rejection mail after commit
      if (update.status === 'rejected' && existingData.createdByEmail) {
        rejectedEventsForEmail.push({
          ...existingData,
          id: update.eventId,
          reason: update.reason ?? '',
        });
      }

      // 如果是 rejected 且有提供 reason，則加入 rejectedReason
      if (update.status === 'rejected' && update.reason) {
        updateData.rejectedReason = update.reason;
      } else if (update.status === 'approved') {
        updateData.rejectedReason = null;

        if (existingData.artists && Array.isArray(existingData.artists)) {
          approvedEvents.push({
            eventId: update.eventId,
            artistIds: existingData.artists.map((a: { id: string }) => a.id),
          });
        }

        if (existingData.location?.placeId) {
          approvedVenueLinks.push({
            eventId: update.eventId,
            placeId: existingData.location.placeId,
          });
        }

        approvedEventsForEmail.push({ ...existingData, id: update.eventId });
      }

      eventBatch.update(docRef, updateData);
    }

    await withTimeoutAndRetry(() => eventBatch.commit());

    // 狀態一旦成功寫入，立即清除收藏快取，不受後續 artists/venue 同步流程成功與否影響
    // Clear favorite cache since isFavorited caches the event's approval status
    cache.clearPattern('favorite');

    // Batch committed; send before artist/venue sync can throw
    if (rejectedEventsForEmail.length > 0) {
      this.sendRejectionEmailAsync(rejectedEventsForEmail);
    }

    if (approvedEvents.length > 0) {
      await this.batchUpdateArtistsActiveEventIds(approvedEvents);
    }

    if (approvedVenueLinks.length > 0) {
      await this.batchUpdateVenueEventRefs(approvedVenueLinks);
    }

    this.invalidateEventLists();
    this.invalidateArtistAggregates();

    for (let i = 0; i < updates.length; i++) {
      this.invalidateEventKeys(updates[i].eventId, (eventDocs[i].data() as CoffeeEvent)?.slug);
    }

    if (approvedEventsForEmail.length > 0) {
      this.sendApprovalEmailAsync(approvedEventsForEmail);
    }

    const results: CoffeeEvent[] = updates.map(update => {
      const doc = eventDocs.find(d => d.id === update.eventId);
      if (!doc || !doc.exists) {
        throw new AppError(404, 'EVENT_NOT_FOUND', `活動不存在: ${update.eventId}`);
      }
      return {
        id: doc.id,
        ...doc.data(),
        status: update.status,
        rejectedReason: update.status === 'rejected' ? update.reason || null : null,
        updatedAt: Timestamp.now(),
      } as CoffeeEvent;
    });

    return results;
  }

  private async batchUpdateVenueEventRefs(
    approvedVenueLinks: Array<{ eventId: string; placeId: string }>
  ): Promise<void> {
    if (approvedVenueLinks.length === 0) return;
    await Promise.all(approvedVenueLinks.map(({ eventId }) => syncEventVenue(eventId)));
  }

  // 批次更新 artists 的 activeEventIds（優化版本，減少 DB 查詢）
  private async batchUpdateArtistsActiveEventIds(
    approvedEvents: Array<{ eventId: string; artistIds: string[] }>
  ): Promise<void> {
    if (!db) return;

    try {
      const artistEventMap = new Map<string, string[]>();

      for (const { eventId, artistIds } of approvedEvents) {
        for (const artistId of artistIds) {
          if (!artistEventMap.has(artistId)) {
            artistEventMap.set(artistId, []);
          }
          artistEventMap.get(artistId)?.push(eventId);
        }
      }

      const artistDocs = await Promise.all(
        Array.from(artistEventMap.keys()).map(artistId =>
          withTimeoutAndRetry(() => db.collection('artists').doc(artistId).get())
        )
      );

      const artistBatch = db.batch();

      for (let i = 0; i < artistDocs.length; i++) {
        const artistDoc = artistDocs[i];
        const artistId = Array.from(artistEventMap.keys())[i];
        const eventIds = artistEventMap.get(artistId) || [];

        if (artistDoc.exists) {
          const artistData = artistDoc.data();
          const activeEventIds = artistData?.activeEventIds || [];

          for (const eventId of eventIds) {
            if (!activeEventIds.includes(eventId)) {
              activeEventIds.push(eventId);
            }
          }

          artistBatch.update(artistDoc.ref, { activeEventIds });
        }
      }

      await withTimeoutAndRetry(() => artistBatch.commit());
    } catch (error) {
      console.error('Error batch updating artists activeEventIds:', error);
    }
  }

  private sendApprovalEmailAsync(events: CoffeeEvent[]): void {
    const getUserDisplayName = async (userId: string): Promise<string | undefined> => {
      const user = await this.userService.getUserById(userId);
      return user?.displayName;
    };

    sendEventApprovalEmails(events, getUserDisplayName).catch(err => {
      console.error('Failed to send event approval emails:', err);
    });
  }

  // Fire-and-forget so mail never blocks the review response
  private sendRejectionEmailAsync(events: Array<CoffeeEvent & { reason: string }>): void {
    sendEventRejectionEmails(events, userId => this.userService.isAnonymousUser(userId)).catch(
      err => {
        console.error('Failed to send event rejection emails:', err);
      }
    );
  }

  async resubmitEvent(
    eventId: string,
    userId: string
  ): Promise<Omit<CoffeeEvent, 'createdByEmail' | 'source'>> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(eventId);
    const doc = await withTimeoutAndRetry(() => docRef.get());

    if (!doc.exists) {
      throw new AppError(404, 'EVENT_NOT_FOUND', '活動不存在');
    }

    const existingData = doc.data() as CoffeeEvent;

    if (existingData.createdBy !== userId) {
      throw new AppError(403, 'EVENT_RESUBMIT_FORBIDDEN', '權限不足: 只能重新送審自己的投稿');
    }

    if (existingData.status !== 'rejected') {
      throw new AppError(409, 'EVENT_RESUBMIT_INVALID_STATE', '只能重新送審已拒絕的活動');
    }

    const updateData = {
      status: 'pending' as const,
      rejectedReason: null, // 清除拒絕原因
      updatedAt: Timestamp.now(),
    };

    await withTimeoutAndRetry(() => docRef.update(updateData));

    this.invalidateEvent(eventId, existingData.slug);

    if (existingData.createdByEmail) {
      sendEventSubmissionNotification(existingData.createdByEmail, existingData.title).catch(
        err => {
          console.error('[email] event resubmit notification error:', err);
        }
      );
    }

    const updatedDoc = await withTimeoutAndRetry(() => docRef.get());
    return toPublicEvent({
      id: updatedDoc.id,
      ...updatedDoc.data(),
    } as CoffeeEvent);
  }

  // 更新 artists 的 activeEventIds（只有 approved 時才加入）
  private async updateArtistsActiveEventIds(artistIds: string[], eventId: string): Promise<void> {
    if (!db) return;

    try {
      const artistRefs = artistIds.map(artistId => db.collection('artists').doc(artistId));
      const artistDocs = await Promise.all(
        artistRefs.map(ref => withTimeoutAndRetry(() => ref.get()))
      );

      const batch = db.batch();

      for (let i = 0; i < artistDocs.length; i++) {
        const artistDoc = artistDocs[i];
        if (artistDoc.exists) {
          const artistData = artistDoc.data();
          const activeEventIds = artistData?.activeEventIds || [];

          if (!activeEventIds.includes(eventId)) {
            activeEventIds.push(eventId);
          }

          batch.update(artistRefs[i], { activeEventIds });
        }
      }

      await withTimeoutAndRetry(() => batch.commit());
    } catch (error) {
      console.error('Error updating artists activeEventIds:', error);
    }
  }

  async deleteEvent(eventId: string, userId: string, userRole: string): Promise<void> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(eventId);
    const doc = await withTimeoutAndRetry(() => docRef.get());

    if (!doc.exists) {
      throw new AppError(404, 'EVENT_NOT_FOUND', '活動不存在');
    }

    const eventData = doc.data() as CoffeeEvent;

    if (userRole !== 'admin' && eventData?.createdBy !== userId) {
      throw new AppError(403, 'EVENT_DELETE_FORBIDDEN', '權限不足');
    }

    await this.userService.removeAllFavoritesForEvent(eventId);

    if (eventData?.artists && Array.isArray(eventData.artists)) {
      await this.removeEventFromArtists(
        eventData.artists.map((a: { id: string }) => a.id),
        eventId
      );
    }

    await withTimeoutAndRetry(() => docRef.delete());

    this.invalidateEvent(eventId, eventData.slug);
    this.invalidateArtistAggregates();
  }

  private async removeEventFromArtists(artistIds: string[], eventId: string): Promise<void> {
    if (!db) return;

    try {
      const artistRefs = artistIds.map(artistId => db.collection('artists').doc(artistId));
      const artistDocs = await Promise.all(
        artistRefs.map(ref => withTimeoutAndRetry(() => ref.get()))
      );

      const batch = db.batch();

      for (let i = 0; i < artistDocs.length; i++) {
        const artistDoc = artistDocs[i];
        if (artistDoc.exists) {
          const artistData = artistDoc.data();
          const activeEventIds = (artistData?.activeEventIds || []).filter(
            (id: string) => id !== eventId
          );
          batch.update(artistRefs[i], { activeEventIds });
        }
      }

      await withTimeoutAndRetry(() => batch.commit());
    } catch (error) {
      console.error('Error removing event from artists:', error);
    }
  }

  async searchEvents(criteria: {
    query?: string;
    artistName?: string;
    location?: string;
  }): Promise<CoffeeEvent[]> {
    this.checkFirebaseConfig();

    // No result cache: filtering the in-memory base is cheap and never serves ended events.
    let events = await this.getApprovedActiveEventsBase();

    if (criteria.query) {
      const searchTerm = criteria.query.toLowerCase();
      events = events.filter(
        event =>
          event.title.toLowerCase().includes(searchTerm) ||
          (event.description && event.description.toLowerCase().includes(searchTerm))
      );
    }

    if (criteria.location) {
      const locationTerm = criteria.location.toLowerCase();
      events = events.filter(event => event.location.address.toLowerCase().includes(locationTerm));
    }

    if (criteria.artistName) {
      const artistNameTerm = criteria.artistName.toLowerCase();
      events = events.filter(event =>
        event.artists.some(artist => artist.name.toLowerCase().includes(artistNameTerm))
      );
    }

    // The base returns a fresh array, so sorting in place leaves the cache untouched.
    return events.sort((a, b) => a.datetime.start.toMillis() - b.datetime.start.toMillis());
  }

  /** 分頁取得當前用戶投稿活動（與 getFavorites 相同 page/limit 語意） */
  async getUserSubmittedEventsPaginated(
    userId: string,
    page = 1,
    limit = 20
  ): Promise<UserSubmissionsEventsListResponse> {
    this.checkFirebaseConfig();

    const eventsSnapshot = await withTimeoutAndRetry(() =>
      this.collection.where('createdBy', '==', userId).get()
    );

    const events = eventsSnapshot.docs.map(
      doc =>
        ({
          id: doc.id,
          ...doc.data(),
        }) as CoffeeEvent
    );

    const { items, summary, pagination } = paginateMySubmissions(events, page, limit, e =>
      this.timestampToMillis(e.createdAt)
    );
    return { events: toPublicEvents(items), summary, pagination };
  }

  async incrementViewCount(eventId: string): Promise<void> {
    this.checkFirebaseConfig();
    await this.collection.doc(eventId).update({
      viewCount: FieldValue.increment(1),
    });
  }

  async getTrendingEvents(limit: number = 10): Promise<CoffeeEvent[]> {
    this.checkFirebaseConfig();
    // Untrusted query value: NaN falls back to 10, then clamp to 1..20.
    const safeLimit = Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 10, 1), 20);

    // No ranking cache: sorting the in-memory base is cheap and never serves ended events.
    const activeEvents = await this.getApprovedActiveEventsBase();
    return activeEvents.sort((a, b) => (b.viewCount ?? 0) - (a.viewCount ?? 0)).slice(0, safeLimit);
  }

  // Reservation list: upcoming-open events first, then the rest; computed per request from the in-memory base.
  async getReservationEvents(): Promise<ReservationEventItem[]> {
    this.checkFirebaseConfig();
    const base = await this.getApprovedActiveEventsBase();
    const now = Date.now();

    type Candidate = {
      event: (typeof base)[number];
      url: string;
      startAtMs?: number;
      startMs: number;
    };
    const candidates: Candidate[] = [];
    for (const event of base) {
      // Same rule as the write-side reservationUrlSchema: http(s) only, so free text never surfaces.
      const url = typeof event.reservation?.url === 'string' ? event.reservation.url.trim() : '';
      if (event.status !== 'approved' || event.datetime.end.toMillis() <= now) continue;
      if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
      // A hand-written startAt may not be a Timestamp; treat it as unset.
      const rawStartAt = event.reservation?.startAt?.toMillis?.();
      candidates.push({
        event,
        url,
        startAtMs:
          typeof rawStartAt === 'number' && Number.isFinite(rawStartAt) ? rawStartAt : undefined,
        startMs: this.timestampToMillis(event.datetime.start),
      });
    }

    const byId = (a: Candidate, b: Candidate) =>
      a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0;
    const isUpcoming = (c: Candidate) => c.startAtMs !== undefined && c.startAtMs > now;

    const upcoming = candidates
      .filter(isUpcoming)
      .sort((a, b) => a.startAtMs! - b.startAtMs! || a.startMs - b.startMs || byId(a, b));
    const others = candidates
      .filter(c => !isUpcoming(c))
      .sort((a, b) => a.startMs - b.startMs || byId(a, b));

    return [...upcoming, ...others].slice(0, 20).map(({ event: e, url, startAtMs }) => ({
      id: e.id,
      slug: e.slug ?? null,
      title: e.title,
      ...(e.mainImage ? { mainImage: e.mainImage } : {}),
      ...(e.untilGone ? { untilGone: true } : {}),
      datetime: { start: e.datetime.start, end: e.datetime.end },
      // Corrupted docs may hold a non-array or nameless artists; keep the response contract intact.
      artists: (Array.isArray(e.artists) ? e.artists : [])
        .filter(a => typeof a?.id === 'string' && typeof a?.name === 'string')
        .map(a => ({ id: a.id, name: a.name })),
      reservation: {
        url,
        ...(startAtMs !== undefined ? { startAt: e.reservation?.startAt } : {}),
      },
    }));
  }

  // A hand-written doc may hold a non-Timestamp createdAt; treat it as oldest instead of throwing.
  private timestampToMillis(timestamp: Timestamp | undefined): number {
    return timestamp?.toMillis?.() ?? 0;
  }

  private sortEvents(
    events: CoffeeEvent[],
    sortBy?: 'title' | 'startTime' | 'createdAt',
    sortOrder: 'asc' | 'desc' = 'desc'
  ): CoffeeEvent[] {
    if (!sortBy) {
      return events.sort((a, b) => {
        return this.timestampToMillis(b.createdAt) - this.timestampToMillis(a.createdAt);
      });
    }

    return events.sort((a, b) => {
      let comparison = 0;

      switch (sortBy) {
        case 'title':
          comparison = a.title.localeCompare(b.title);
          break;
        case 'startTime':
          comparison =
            this.timestampToMillis(a.datetime.start) - this.timestampToMillis(b.datetime.start);
          break;
        case 'createdAt':
          comparison = this.timestampToMillis(a.createdAt) - this.timestampToMillis(b.createdAt);
          break;
        default:
          comparison = this.timestampToMillis(b.createdAt) - this.timestampToMillis(a.createdAt);
      }

      return sortOrder === 'desc' ? -comparison : comparison;
    });
  }
}
