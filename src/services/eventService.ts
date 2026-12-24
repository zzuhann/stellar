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
import { withCreatedByRole } from './createdByRole';
import { cache } from '../utils/cache';
import { generateEventSlug } from '../utils/eventSlug';
import { generatePreviewKey } from '../utils/eventPreview';
import {
  PrivateEventField,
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
  sendHostPreviewActionNotification,
} from './emailService';
import { AppError } from '../utils/AppError';

export class EventService {
  private collection = hasFirebaseConfig && db ? db.collection('coffeeEvents') : null;
  private userService = new UserService();

  // Approved, not-ended events with corrupted datetimes dropped and submitter email and source stripped.
  // Cached 24h with a lock; expiry is re-checked on every read so callers never see ended events.
  async getApprovedActiveEventsBase(): Promise<Omit<CoffeeEvent, PrivateEventField>[]> {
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
    // 如果是 Firebase Timestamp 格式（包含 _seconds）
    if (dateValue && typeof dateValue === 'object' && '_seconds' in dateValue) {
      return Timestamp.fromMillis(
        dateValue._seconds * 1000 + Math.floor(dateValue._nanoseconds / 1000000)
      );
    }
    // 如果是 Date 物件或字串
    if (dateValue instanceof Date) {
      return Timestamp.fromDate(dateValue);
    }
    // 如果是字串
    if (typeof dateValue === 'string') {
      return Timestamp.fromDate(new Date(dateValue));
    }
    // 如果是 number
    if (typeof dateValue === 'number') {
      return Timestamp.fromMillis(dateValue);
    }
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid date value', 'datetime');
  }

  // 根據 zoom 級別計算緯度範圍（度數）
  private getLatitudeDeltaFromZoom(zoom: number): number {
    // 基於 Web Mercator 投影的近似計算
    // zoom 0: ~180 度, zoom 10: ~0.35 度, zoom 15: ~0.01 度
    return 360 / Math.pow(2, zoom + 1);
  }

  // 根據 zoom 級別和緯度計算經度範圍（度數）
  private getLongitudeDeltaFromZoom(zoom: number, latitude: number): number {
    const latitudeDelta = this.getLatitudeDeltaFromZoom(zoom);
    // 在不同緯度，經度的度數代表的實際距離不同
    // 使用 cos(latitude) 進行修正
    const latRad = (latitude * Math.PI) / 180;
    return latitudeDelta / Math.cos(latRad);
  }

  async getPendingEvents(): Promise<CoffeeEvent[]> {
    this.checkFirebaseConfig();
    // pending 狀態不快取，因為需要即時性
    const snapshot = await withTimeoutAndRetry(() =>
      this.collection.where('status', '==', 'pending').orderBy('createdAt', 'desc').get()
    );

    return withCreatedByRole(
      snapshot.docs.map(doc => withNormalizedSource({ id: doc.id, ...doc.data() } as CoffeeEvent))
    );
  }

  // 新增：進階篩選和分頁功能
  async getEventsWithFilters(
    filters: EventFilterParams,
    userId?: string
  ): Promise<EventsResponse | EventsResponseWithFavorite> {
    this.checkFirebaseConfig();

    // 設定預設值
    const page = filters.page || 1;
    const limit = Math.min(filters.limit || 50, 100); // 最大限制100筆
    const skip = (page - 1) * limit;

    let events: CoffeeEvent[];

    // 如果有創建者篩選，需要單獨查詢（無法使用共用快取）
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

      // 審核狀態篩選
      if (filters.status) {
        events = events.filter(event => event.status === filters.status);
      }
    } else if (!filters.status || filters.status === 'approved') {
      // 使用分層快取的基礎資料（所有請求共用，防止雪崩）
      events = await this.getApprovedActiveEventsBase();
    } else {
      // 其他狀態 (pending, rejected)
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

    // 搜尋篩選
    if (filters.search) {
      const searchTerm = filters.search.toLowerCase();
      events = events.filter(
        event =>
          event.title.toLowerCase().includes(searchTerm) ||
          event.artists.some(artist => artist.name.toLowerCase().includes(searchTerm)) ||
          (event.description && event.description.toLowerCase().includes(searchTerm)) ||
          event.location.address.toLowerCase().includes(searchTerm)
      );
    }

    // 地區篩選
    if (filters.region) {
      const regionTerm = filters.region.toLowerCase();
      events = events.filter(event => event.location.address.toLowerCase().includes(regionTerm));
    }

    // 藝人篩選（在記憶體中進行）
    if (filters.artistId) {
      events = events.filter(event => event.artists.some(artist => artist.id === filters.artistId));
    }

    // 時間範圍篩選 - 檢查活動時間區間與查詢區間是否有重疊
    if (filters.startTimeFrom || filters.startTimeTo) {
      events = events.filter(event => {
        const eventStartTime = event.datetime.start.toMillis();
        const eventEndTime = event.datetime.end.toMillis();

        // 如果只有開始時間，檢查活動是否在開始時間之後開始或正在進行
        if (filters.startTimeFrom && !filters.startTimeTo) {
          const fromTime = new Date(filters.startTimeFrom).getTime();
          return eventEndTime >= fromTime; // 活動結束時間 >= 查詢開始時間
        }

        // 如果只有結束時間，檢查活動是否在結束時間之前結束或正在進行
        if (filters.startTimeTo && !filters.startTimeFrom) {
          const toTime = new Date(filters.startTimeTo).getTime();
          return eventStartTime <= toTime; // 活動開始時間 <= 查詢結束時間
        }

        // 如果有完整的時間區間，檢查兩個區間是否重疊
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

    // 排序處理
    const sortedEvents = this.sortEvents(events, filters.sortBy, filters.sortOrder);

    // 分頁處理；datetime 序列化為 ISO 字串，統一 GET /events 與 /events/map-data 的回應格式
    const finalPaginatedEvents = serializeEventsDatetime(
      toPublicEvents(sortedEvents.slice(skip, skip + limit))
    );

    // 如果需要檢查收藏狀態
    if (userId) {
      const eventIds = finalPaginatedEvents.map(e => e.id);
      const favoritedEventIds = await this.userService.checkFavoritesBatch(userId, eventIds);

      const eventsWithFavorite = finalPaginatedEvents.map(event => ({
        ...event,
        isFavorited: favoritedEventIds.has(event.id),
      }));

      return {
        events: eventsWithFavorite,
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

    // 不需要額外快取，因為基礎資料已經使用 getWithLock 快取
    return {
      events: finalPaginatedEvents,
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

  // 新增：地圖資料 API
  async getMapData(params: MapDataParams, userId?: string): Promise<MapDataResponse> {
    this.checkFirebaseConfig();

    const status = params.status || 'active';

    // 使用分層快取的基礎資料（所有請求共用，防止雪崩）
    // 基礎資料已經篩選過 approved 且未過期的活動
    let events = await this.getApprovedActiveEventsBase();

    const now = Date.now();

    // 如果有指定 status 參數，額外篩選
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

    // 藝人篩選（在記憶體中進行）
    if (params.artistId) {
      events = events.filter(event => event.artists.some(artist => artist.id === params.artistId));
    }

    // 搜尋篩選
    if (params.search) {
      const searchTerm = params.search.toLowerCase();
      events = events.filter(
        event =>
          event.title.toLowerCase().includes(searchTerm) ||
          event.artists.some(artist => artist.name.toLowerCase().includes(searchTerm)) ||
          (event.description && event.description.toLowerCase().includes(searchTerm)) ||
          event.location.address.toLowerCase().includes(searchTerm)
      );
    }

    // 地區篩選
    if (params.region) {
      const regionTerm = params.region.toLowerCase();
      events = events.filter(event => event.location.address.toLowerCase().includes(regionTerm));
    }

    // 地圖視窗篩選
    let viewBounds: { minLat: number; maxLat: number; minLng: number; maxLng: number } | null =
      null;

    // 優先使用 bounds 參數
    if (params.bounds) {
      const [lat1, lng1, lat2, lng2] = params.bounds.split(',').map(Number);
      viewBounds = {
        minLat: Math.min(lat1, lat2),
        maxLat: Math.max(lat1, lat2),
        minLng: Math.min(lng1, lng2),
        maxLng: Math.max(lng1, lng2),
      };
    }
    // 如果沒有 bounds 但有 center + zoom，計算視窗邊界
    else if (params.center && params.zoom !== undefined) {
      const [centerLat, centerLng] = params.center.split(',').map(Number);

      // 根據 zoom 級別計算視窗大小（度數）
      // zoom 越高，視窗越小
      const latDelta = this.getLatitudeDeltaFromZoom(params.zoom);
      const lngDelta = this.getLongitudeDeltaFromZoom(params.zoom, centerLat);

      viewBounds = {
        minLat: centerLat - latDelta / 2,
        maxLat: centerLat + latDelta / 2,
        minLng: centerLng - lngDelta / 2,
        maxLng: centerLng + lngDelta / 2,
      };
    }

    // 套用視窗篩選
    if (viewBounds) {
      events = events.filter(event => {
        // 檢查座標是否存在且有效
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

    // 轉換為地圖格式並按開始時間排序
    const filteredEvents = events
      .filter(event => {
        // 確保活動有完整的座標資料
        return event.location?.coordinates?.lat && event.location?.coordinates?.lng;
      })
      .sort((a, b) => {
        // 按開始時間排序 (時間早的在前)
        return a.datetime.start.toMillis() - b.datetime.start.toMillis();
      });

    // 批量查詢收藏狀態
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

  async prepareEventForResponse(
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

    // 先嘗試直接用 Firestore ID 查詢
    const doc = await withTimeoutAndRetry(() => this.collection.doc(eventId).get());

    if (doc.exists) {
      const rawEvent = { id: doc.id, ...doc.data() } as CoffeeEvent;
      if (!isAllowed(rawEvent)) return null;
      cache.set(cacheKey, rawEvent, 1440, cacheVersion);
      return this.prepareEventForResponse(rawEvent, userId);
    }

    // Firestore ID 找不到時，改用 slug 查詢
    const slugSnapshot = await withTimeoutAndRetry(() =>
      this.collection.where('slug', '==', eventId).limit(1).get()
    );

    if (slugSnapshot.empty) {
      return null;
    }

    const slugDoc = slugSnapshot.docs[0];
    const rawEvent = { id: slugDoc.id, ...slugDoc.data() } as CoffeeEvent;

    if (!isAllowed(rawEvent)) return null;

    // 同時以 slug 和實際 ID 快取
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

    // 驗證所有藝人是否存在且已審核（並行查詢）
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

    // 驗證座標資料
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

    // 先預先生成 docRef 以取得 ID，供生成 slug 使用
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
      // Imported events get the secret for the host preview link (admin-only field)
      ...(eventData.source === 'import' && { previewKey: generatePreviewKey() }),
      status: 'pending' as const,
      createdBy: userId,
      createdByEmail: userEmail || undefined,
      createdAt: now,
      updatedAt: now,
    };

    await withTimeoutAndRetry(() => docRef.set(newEvent));

    // 清除相關快取（新增事件會影響藝人的活動統計）
    cache.clearPattern('events:');
    cache.clearPattern('map-data:');
    cache.clearPattern('admin:events:');

    // 清除相關 artists 的 eventCount 快取
    eventData.artistIds.forEach((artistId: string) => {
      cache.delete(`artist:${artistId}:eventCount`);
    });

    // 清除 artists 統計快取（因為新增事件會影響藝人的活動數量）
    cache.clearPattern('artists:stats:');

    // 通知管理員有新投稿（非同步，不阻塞回應）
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
  ): Promise<Omit<CoffeeEvent, PrivateEventField>> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(eventId);
    const doc = await withTimeoutAndRetry(() => docRef.get());

    if (!doc.exists) {
      throw new AppError(404, 'EVENT_NOT_FOUND', '活動不存在');
    }

    const eventData = doc.data() as CoffeeEvent;

    // 檢查權限：管理員、投稿者可以編輯
    if (userRole !== 'admin' && eventData?.createdBy !== userId) {
      throw new AppError(403, 'EVENT_EDIT_FORBIDDEN', '權限不足');
    }

    // 準備更新資料
    const updates: Record<string, unknown> = {
      updatedAt: Timestamp.now(),
    };

    // 只更新提供的欄位
    if (updateData.title !== undefined) updates.title = updateData.title;
    if (updateData.description !== undefined) updates.description = updateData.description;
    if (updateData.location !== undefined) {
      // 驗證座標資料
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

    // 處理時間資料
    if (updateData.datetime) {
      updates.datetime = {
        start: this.parseDateTime(updateData.datetime.start),
        end: this.parseDateTime(updateData.datetime.end),
      };
    }

    await syncEventVenue(eventId, updates);

    // 清除相關快取
    cache.clearPattern('events:');
    cache.clearPattern('map-data:');
    cache.delete(`event:${eventId}`);
    if (eventData.slug) cache.delete(`event:${eventData.slug}`);
    cache.clearPattern('admin:events:');
    // Favorites responses embed full event docs (dates, untilGone)
    cache.clearPattern('favorites:');
    // Top artists counts approved, not-ended events, so only a date change on one can shift it.
    if (updateData.datetime && eventData.status === 'approved') cache.clearPattern('artists:top:');

    // 清除相關藝人的統計快取（編輯事件可能會影響藝人的活動統計）
    if (eventData?.artists && Array.isArray(eventData.artists)) {
      eventData.artists.forEach((artist: { id: string }) => {
        cache.delete(`artist:${artist.id}:eventCount`);
      });
      // 清除統計快取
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

    await withTimeoutAndRetry(() => docRef.update(this.buildStatusUpdate(status, reason)));

    return this.finishStatusChange(eventId, existingData, status, reason);
  }

  /** Fields written when an event is approved or rejected. */
  buildStatusUpdate(status: 'approved' | 'rejected', reason?: string): Record<string, unknown> {
    const updateData: Record<string, unknown> = {
      status,
      updatedAt: Timestamp.now(),
    };

    // 如果是 rejected 且有提供 reason，則加入 rejectedReason
    if (status === 'rejected' && reason) {
      updateData.rejectedReason = reason;
    }
    // 如果是 approved，清除之前的 rejectedReason
    else if (status === 'approved') {
      updateData.rejectedReason = null;
    }
    return updateData;
  }

  /**
   * Everything a review does after the status write: mails, artist activeEventIds, venue sync,
   * caches. Shared by the admin review and the host's preview publish so both behave the same.
   * `existingData` is the event as it was before the write.
   */
  async finishStatusChange(
    eventId: string,
    existingData: CoffeeEvent,
    status: 'approved' | 'rejected',
    reason?: string
  ): Promise<CoffeeEvent> {
    const docRef = this.collection.doc(eventId);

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

    // 清除相關快取
    cache.clearPattern('events:');
    cache.clearPattern('map-data:');
    cache.delete(`event:${eventId}`);
    if (existingData.slug) cache.delete(`event:${existingData.slug}`);
    cache.clearPattern('admin:events:');

    // 清除基礎快取，因為 activeEventIds 改變會影響統計
    cache.delete('artists:approved');
    // 清除熱門藝人快取，因為活動數量改變會影響排名
    cache.clearPattern('artists:top:');

    const updatedDoc = await withTimeoutAndRetry(() => docRef.get());
    const updatedEvent = {
      id: updatedDoc.id,
      ...updatedDoc.data(),
    } as CoffeeEvent;

    // 審核通過時寄送通知信（非同步，不阻塞回應）
    if (status === 'approved' && existingData.createdByEmail) {
      this.sendApprovalEmailAsync([{ ...existingData, id: eventId }]);
    }

    return updatedEvent;
  }

  // 批次審核活動 (減少快取清除次數)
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

    // 先讀取所有需要更新的 events，以便取得 artists 資訊
    const eventDocs = await Promise.all(
      updates.map(update => withTimeoutAndRetry(() => this.collection.doc(update.eventId).get()))
    );

    // 檢查所有 events 是否存在
    const missingEvents = eventDocs
      .map((doc, index) => (!doc.exists ? updates[index].eventId : null))
      .filter((id): id is string => id !== null);

    if (missingEvents.length > 0) {
      throw new AppError(404, 'EVENT_NOT_FOUND', `活動不存在: ${missingEvents.join(', ')}`);
    }

    // 使用 Firestore 的 batch 操作批次更新 events
    const eventBatch = db.batch();
    const approvedEvents: Array<{ eventId: string; artistIds: string[] }> = [];
    const approvedVenueLinks: Array<{ eventId: string; placeId: string }> = [];
    const approvedEventsForEmail: CoffeeEvent[] = [];
    const rejectedEventsForEmail: Array<CoffeeEvent & { reason: string }> = [];

    // 為每個活動建立個別的更新資料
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
      }
      // 如果是 approved，清除之前的 rejectedReason
      else if (update.status === 'approved') {
        updateData.rejectedReason = null;

        // 收集需要更新 activeEventIds 的 artists
        if (existingData.artists && Array.isArray(existingData.artists)) {
          approvedEvents.push({
            eventId: update.eventId,
            artistIds: existingData.artists.map((a: { id: string }) => a.id),
          });
        }

        // 收集需要更新 eventRefs 的 venue
        if (existingData.location?.placeId) {
          approvedVenueLinks.push({
            eventId: update.eventId,
            placeId: existingData.location.placeId,
          });
        }

        // 收集用於寄信的 event 資料
        approvedEventsForEmail.push({ ...existingData, id: update.eventId });
      }

      eventBatch.update(docRef, updateData);
    }

    // 執行批次更新 events
    await withTimeoutAndRetry(() => eventBatch.commit());

    // 狀態一旦成功寫入，立即清除收藏快取，不受後續 artists/venue 同步流程成功與否影響
    // Clear favorite cache since isFavorited caches the event's approval status
    cache.clearPattern('favorite');

    // Batch committed; send before artist/venue sync can throw
    if (rejectedEventsForEmail.length > 0) {
      this.sendRejectionEmailAsync(rejectedEventsForEmail);
    }

    // 批次更新所有相關 artists 的 activeEventIds
    if (approvedEvents.length > 0) {
      await this.batchUpdateArtistsActiveEventIds(approvedEvents);
    }

    // 批次更新所有相關 venue 的 eventRefs + eventCount
    if (approvedVenueLinks.length > 0) {
      await this.batchUpdateVenueEventRefs(approvedVenueLinks);
    }

    // 清除相關快取（只清一次，大幅減少 DB 負擔）
    cache.clearPattern('events:');
    cache.clearPattern('map-data:');
    cache.clearPattern('admin:events:');
    // 清除基礎快取，因為 activeEventIds 改變會影響統計
    cache.delete('artists:approved');
    // 清除熱門藝人快取，因為活動數量改變會影響排名
    cache.clearPattern('artists:top:');

    // 清除相關活動的個別快取
    for (let i = 0; i < updates.length; i++) {
      cache.delete(`event:${updates[i].eventId}`);
      const slug = (eventDocs[i].data() as CoffeeEvent)?.slug;
      if (slug) cache.delete(`event:${slug}`);
    }

    // 審核通過時寄送通知信（非同步，不阻塞回應）
    if (approvedEventsForEmail.length > 0) {
      this.sendApprovalEmailAsync(approvedEventsForEmail);
    }

    // 返回更新的結果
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
      // 收集所有需要更新的 artistId 和對應的 eventIds
      const artistEventMap = new Map<string, string[]>();

      for (const { eventId, artistIds } of approvedEvents) {
        for (const artistId of artistIds) {
          if (!artistEventMap.has(artistId)) {
            artistEventMap.set(artistId, []);
          }
          artistEventMap.get(artistId)?.push(eventId);
        }
      }

      // 批次讀取所有 artists
      const artistDocs = await Promise.all(
        Array.from(artistEventMap.keys()).map(artistId =>
          withTimeoutAndRetry(() => db.collection('artists').doc(artistId).get())
        )
      );

      // 使用 batch 批次更新
      const artistBatch = db.batch();

      for (let i = 0; i < artistDocs.length; i++) {
        const artistDoc = artistDocs[i];
        const artistId = Array.from(artistEventMap.keys())[i];
        const eventIds = artistEventMap.get(artistId) || [];

        if (artistDoc.exists) {
          const artistData = artistDoc.data();
          const activeEventIds = artistData?.activeEventIds || [];

          // 加入所有新的 eventIds（去重）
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

  // 非同步寄送審核通過通知信（不阻塞主流程）
  // Events an admin still owns (e.g. imported for a host) get no approval mail: the admin approved it.
  private sendApprovalEmailAsync(events: CoffeeEvent[]): void {
    const users = new Map<string, ReturnType<UserService['getUserById']>>();
    const getUser = (userId: string) => {
      if (!users.has(userId)) users.set(userId, this.userService.getUserById(userId));
      return users.get(userId)!;
    };
    const getUserDisplayName = async (userId: string): Promise<string | undefined> =>
      (await getUser(userId))?.displayName;
    const isAdminUser = async (userId: string): Promise<boolean> =>
      (await getUser(userId))?.role === 'admin';

    sendEventApprovalEmails(events, getUserDisplayName, isAdminUser).catch(err => {
      console.error('Failed to send event approval emails:', err);
    });
  }

  // Fire-and-forget so mail never blocks the review response
  // Same as approval: an admin rejecting an import it still owns gets no mail.
  private sendRejectionEmailAsync(events: Array<CoffeeEvent & { reason: string }>): void {
    const isAdminUser = async (userId: string): Promise<boolean> =>
      (await this.userService.getUserById(userId))?.role === 'admin';

    sendEventRejectionEmails(
      events,
      userId => this.userService.isAnonymousUser(userId),
      isAdminUser
    ).catch(err => {
      console.error('Failed to send event rejection emails:', err);
    });
  }

  // 重新送審功能
  async resubmitEvent(
    eventId: string,
    userId: string
  ): Promise<Omit<CoffeeEvent, PrivateEventField>> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(eventId);
    const doc = await withTimeoutAndRetry(() => docRef.get());

    if (!doc.exists) {
      throw new AppError(404, 'EVENT_NOT_FOUND', '活動不存在');
    }

    const existingData = doc.data() as CoffeeEvent;

    // 檢查權限：只有創建者可以重新送審
    if (existingData.createdBy !== userId) {
      throw new AppError(403, 'EVENT_RESUBMIT_FORBIDDEN', '權限不足: 只能重新送審自己的投稿');
    }

    // 只有 rejected 狀態可以重新送審
    if (existingData.status !== 'rejected') {
      throw new AppError(409, 'EVENT_RESUBMIT_INVALID_STATE', '只能重新送審已拒絕的活動');
    }

    const updateData = {
      status: 'pending' as const,
      rejectedReason: null, // 清除拒絕原因
      updatedAt: Timestamp.now(),
    };

    await withTimeoutAndRetry(() => docRef.update(updateData));

    // 清除相關快取
    cache.clearPattern('events:');
    cache.clearPattern('map-data:');
    cache.delete(`event:${eventId}`);
    if (existingData.slug) cache.delete(`event:${existingData.slug}`);
    cache.clearPattern('admin:events:');

    // 通知管理員有重新送審（非同步，不阻塞回應）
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

    // 檢查權限：管理員、投稿者可以刪除
    if (userRole !== 'admin' && eventData?.createdBy !== userId) {
      throw new AppError(403, 'EVENT_DELETE_FORBIDDEN', '權限不足');
    }

    // 刪除所有用戶對此活動的收藏
    await this.userService.removeAllFavoritesForEvent(eventId);

    // 從相關 artists 的 activeEventIds 中移除
    if (eventData?.artists && Array.isArray(eventData.artists)) {
      await this.removeEventFromArtists(
        eventData.artists.map((a: { id: string }) => a.id),
        eventId
      );
    }

    // 直接刪除文件（不再使用軟刪除）
    await withTimeoutAndRetry(() => docRef.delete());

    // 清除相關快取
    cache.clearPattern('events:');
    cache.clearPattern('map-data:');
    cache.delete(`event:${eventId}`);
    if (eventData.slug) cache.delete(`event:${eventData.slug}`);
    cache.clearPattern('admin:events:');

    // 清除基礎快取，因為 activeEventIds 改變會影響統計
    cache.delete('artists:approved');
    // 清除熱門藝人快取，因為活動數量改變會影響排名
    cache.clearPattern('artists:top:');

    // 主辦認領匯入活動後自己刪掉：通知管理員。管理員自己刪、一般投稿都不寄。
    // Fire-and-forget: a mail failure must not fail the delete.
    if (eventData.source === 'import' && userRole !== 'admin') {
      sendHostPreviewActionNotification({
        action: 'deleted',
        eventId,
        eventTitle: eventData.title,
        claimerEmail: eventData.createdByEmail,
      }).catch(err => console.error('[email] host delete notification error:', err));
    }
  }

  // 從 artists 的 activeEventIds 中移除 eventId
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

    // 客戶端過濾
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

    // 藝人名稱搜尋（在新的 artists 陣列中搜尋）
    if (criteria.artistName) {
      const artistNameTerm = criteria.artistName.toLowerCase();
      events = events.filter(event =>
        event.artists.some(artist => artist.name.toLowerCase().includes(artistNameTerm))
      );
    }

    // The base returns a fresh array, so sorting in place leaves the cache untouched.
    return events.sort((a, b) => a.datetime.start.toMillis() - b.datetime.start.toMillis());
  }

  /** 與前端「我的投稿」一致：rejected 置頂，其餘依建立時間新到舊 */
  private sortEventsForMySubmissionsList(events: CoffeeEvent[]): CoffeeEvent[] {
    return [...events].sort((a, b) => {
      const ar = a.status === 'rejected' ? 0 : 1;
      const br = b.status === 'rejected' ? 0 : 1;
      if (ar !== br) return ar - br;
      return this.timestampToMillis(b.createdAt) - this.timestampToMillis(a.createdAt);
    });
  }

  /** 分頁取得當前用戶投稿活動（與 getFavorites 相同 page/limit 語意） */
  async getUserSubmittedEventsPaginated(
    userId: string,
    page = 1,
    limit = 20
  ): Promise<UserSubmissionsEventsListResponse> {
    this.checkFirebaseConfig();

    const safePage = Math.max(1, page);
    const safeLimit = Math.min(Math.max(1, limit), 100);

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

    const sorted = this.sortEventsForMySubmissionsList(events);

    const pending = sorted.filter(e => e.status === 'pending').length;
    const approved = sorted.filter(e => e.status === 'approved').length;
    const total = sorted.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);
    const clampedPage = total === 0 ? 1 : Math.min(safePage, Math.max(1, totalPages));
    const skipClamped = (clampedPage - 1) * safeLimit;
    const pageItems = sorted.slice(skipClamped, skipClamped + safeLimit);

    return {
      events: toPublicEvents(pageItems),
      summary: { total, pending, approved },
      pagination: {
        page: clampedPage,
        limit: safeLimit,
        total,
        totalPages,
      },
    };
  }

  // 自動清理過期活動的方法（用於 Cloud Function）
  async cleanupExpiredEvents(): Promise<void> {
    this.checkFirebaseConfig();
    const oneWeekAgo = Timestamp.fromDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));

    const expiredEvents = await withTimeoutAndRetry(() =>
      this.collection.where('datetime.end', '<', oneWeekAgo).get()
    );

    if (!db) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Firebase 問題，請檢查環境變數');
    }

    if (expiredEvents.size === 0) {
      return;
    }

    const batch = db.batch();

    expiredEvents.docs.forEach(doc => {
      // 直接刪除過期活動（不再使用軟刪除）
      batch.delete(doc.ref);
    });

    await batch.commit();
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

  // 私有方法：活動排序
  private sortEvents(
    events: CoffeeEvent[],
    sortBy?: 'title' | 'startTime' | 'createdAt',
    sortOrder: 'asc' | 'desc' = 'desc'
  ): CoffeeEvent[] {
    if (!sortBy) {
      // 預設按創建時間排序（最新在前）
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
