import { db, hasFirebaseConfig } from '../config/firebase';
import { withTimeoutAndRetry } from '../utils/firestoreTimeout';
import { Artist, CoffeeEvent, Venue, VenueStatus } from '../models/types';
import { cache } from '../utils/cache';
import { AppError } from '../utils/AppError';
import { withNormalizedSource } from '../utils/eventSanitizer';
import { withCreatedByRole } from './createdByRole';

const ADMIN_CACHE_TTL_MINUTES = 24 * 60;

export interface AdminQueryParams {
  search?: string;
  slug?: string;
  id?: string;
  status?: 'pending' | 'approved' | 'rejected';
  page?: number;
  limit?: number;
}

export interface AdminVenueQueryParams {
  search?: string;
  status?: VenueStatus;
  page?: number;
  limit?: number;
}

export interface AdminPaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export class AdminService {
  private eventsCollection = hasFirebaseConfig && db ? db.collection('coffeeEvents') : null;
  private artistsCollection = hasFirebaseConfig && db ? db.collection('artists') : null;
  private venuesCollection = hasFirebaseConfig && db ? db.collection('venues') : null;

  private checkFirebaseConfig() {
    if (!hasFirebaseConfig || !db) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Firebase 問題，請檢查環境變數');
    }
  }

  private resolvePagination(params: { page?: number; limit?: number }): {
    page: number;
    limit: number;
    skip: number;
  } {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(Math.max(1, params.limit ?? 20), 50);
    const skip = (page - 1) * limit;
    return { page, limit, skip };
  }

  async getAdminEvents(params: AdminQueryParams): Promise<AdminPaginatedResponse<CoffeeEvent>> {
    this.checkFirebaseConfig();

    // id 精確查詢，優先處理
    if (params.id) {
      const doc = await withTimeoutAndRetry(() => this.eventsCollection!.doc(params.id!).get());
      if (!doc.exists) {
        return {
          data: [],
          pagination: { page: 1, limit: params.limit ?? 20, total: 0, totalPages: 0 },
        };
      }
      const event = withNormalizedSource({ id: doc.id, ...doc.data() } as CoffeeEvent);
      return {
        data: await withCreatedByRole([event]),
        pagination: { page: 1, limit: params.limit ?? 20, total: 1, totalPages: 1 },
      };
    }

    // slug 精確查詢
    if (params.slug) {
      const snapshot = await withTimeoutAndRetry(() =>
        this.eventsCollection!.where('slug', '==', params.slug).limit(1).get()
      );
      if (snapshot.empty) {
        return {
          data: [],
          pagination: { page: 1, limit: params.limit ?? 20, total: 0, totalPages: 0 },
        };
      }
      const event = withNormalizedSource({
        id: snapshot.docs[0].id,
        ...snapshot.docs[0].data(),
      } as CoffeeEvent);
      return {
        data: await withCreatedByRole([event]),
        pagination: { page: 1, limit: params.limit ?? 20, total: 1, totalPages: 1 },
      };
    }

    const { page, limit, skip } = this.resolvePagination(params);

    // Fetch all events for the given status, using in-memory cache to reduce Firestore reads
    const cacheKey = params.status ? `admin:events:status:${params.status}` : 'admin:events:all';
    const cacheVersion = cache.version();
    let events = cache.get<CoffeeEvent[]>(cacheKey);

    if (!events) {
      let baseQuery: FirebaseFirestore.Query = this.eventsCollection!;
      if (params.status) {
        baseQuery = baseQuery.where('status', '==', params.status);
      }

      const snapshot = await withTimeoutAndRetry(() => baseQuery.get());
      events = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }) as CoffeeEvent);

      events.sort((a, b) => {
        const aMs = a.createdAt?.toMillis?.() ?? 0;
        const bMs = b.createdAt?.toMillis?.() ?? 0;
        return bMs - aMs;
      });

      cache.set(cacheKey, events, ADMIN_CACHE_TTL_MINUTES, cacheVersion);
    }

    // Apply search filter in memory (not cached, since search terms vary widely)
    let filtered = events;
    if (params.search) {
      const term = params.search.toLowerCase();
      filtered = events.filter(e => e.title?.toLowerCase().includes(term));
    }

    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    return {
      // Normalize after the cache read so cached raw docs are never mutated
      data: await withCreatedByRole(filtered.slice(skip, skip + limit).map(withNormalizedSource)),
      pagination: { page, limit, total, totalPages },
    };
  }

  async getAdminArtists(params: AdminQueryParams): Promise<AdminPaginatedResponse<Artist>> {
    this.checkFirebaseConfig();

    // id 精確查詢，優先處理
    if (params.id) {
      const doc = await withTimeoutAndRetry(() => this.artistsCollection!.doc(params.id!).get());
      if (!doc.exists) {
        return {
          data: [],
          pagination: { page: 1, limit: params.limit ?? 20, total: 0, totalPages: 0 },
        };
      }
      const artist = { id: doc.id, ...doc.data() } as Artist;
      return {
        data: [artist],
        pagination: { page: 1, limit: params.limit ?? 20, total: 1, totalPages: 1 },
      };
    }

    // slug 精確查詢
    if (params.slug) {
      const snapshot = await withTimeoutAndRetry(() =>
        this.artistsCollection!.where('slug', '==', params.slug).limit(1).get()
      );
      if (snapshot.empty) {
        return {
          data: [],
          pagination: { page: 1, limit: params.limit ?? 20, total: 0, totalPages: 0 },
        };
      }
      const artist = { id: snapshot.docs[0].id, ...snapshot.docs[0].data() } as Artist;
      return {
        data: [artist],
        pagination: { page: 1, limit: params.limit ?? 20, total: 1, totalPages: 1 },
      };
    }

    const { page, limit, skip } = this.resolvePagination(params);

    // Fetch all artists for the given status, using in-memory cache to reduce Firestore reads
    const cacheKey = params.status ? `admin:artists:status:${params.status}` : 'admin:artists:all';
    const cacheVersion = cache.version();
    let artists = cache.get<Artist[]>(cacheKey);

    if (!artists) {
      let baseQuery: FirebaseFirestore.Query = this.artistsCollection!;
      if (params.status) {
        baseQuery = baseQuery.where('status', '==', params.status);
      }

      const snapshot = await withTimeoutAndRetry(() => baseQuery.get());
      artists = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }) as Artist);

      artists.sort((a, b) => {
        const aMs = a.createdAt?.toMillis?.() ?? 0;
        const bMs = b.createdAt?.toMillis?.() ?? 0;
        return bMs - aMs;
      });

      cache.set(cacheKey, artists, ADMIN_CACHE_TTL_MINUTES, cacheVersion);
    }

    // Apply search filter in memory (not cached, since search terms vary widely)
    let filtered = artists;
    if (params.search) {
      const term = params.search.toLowerCase();
      filtered = artists.filter(
        a =>
          a.stageName?.toLowerCase().includes(term) ||
          (a.stageNameZh && a.stageNameZh.toLowerCase().includes(term)) ||
          (a.groupNames && a.groupNames.some(g => g.toLowerCase().includes(term))) ||
          (a.realName && a.realName.toLowerCase().includes(term))
      );
    }

    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    return {
      data: filtered.slice(skip, skip + limit),
      pagination: { page, limit, total, totalPages },
    };
  }

  async getAdminVenues(params: AdminVenueQueryParams): Promise<AdminPaginatedResponse<Venue>> {
    this.checkFirebaseConfig();

    const { page, limit, skip } = this.resolvePagination(params);

    // Fetch all venues for the given status, using in-memory cache to reduce Firestore reads
    const cacheKey = params.status ? `admin:venues:status:${params.status}` : 'admin:venues:all';
    const cacheVersion = cache.version();
    let venues = cache.get<Venue[]>(cacheKey);

    if (!venues) {
      let baseQuery: FirebaseFirestore.Query = this.venuesCollection!;
      if (params.status) {
        baseQuery = baseQuery.where('status', '==', params.status);
      }

      const snapshot = await withTimeoutAndRetry(() => baseQuery.get());
      // Legacy docs have no tags field; keep the Venue contract (tags is always an array)
      // submission is admin-detail only; keep it out of list responses and this cache
      venues = snapshot.docs.map(doc => {
        const data = { ...doc.data() };
        delete data.submission;
        return { id: doc.id, tags: [], ...data } as Venue;
      });

      venues.sort((a, b) => {
        const aMs = a.createdAt?.toMillis?.() ?? 0;
        const bMs = b.createdAt?.toMillis?.() ?? 0;
        return bMs - aMs;
      });

      cache.set(cacheKey, venues, ADMIN_CACHE_TTL_MINUTES, cacheVersion);
    }

    // Apply search filter in memory (not cached, since search terms vary widely)
    let filtered = venues;
    if (params.search) {
      const term = params.search.toLowerCase();
      filtered = venues.filter(v => v.name?.toLowerCase().includes(term));
    }

    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    return {
      data: filtered.slice(skip, skip + limit),
      pagination: { page, limit, total, totalPages },
    };
  }
}
