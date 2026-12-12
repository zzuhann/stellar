import { db, hasFirebaseConfig } from '../config/firebase';
import { withTimeoutAndRetry } from '../utils/firestoreTimeout';
import { Artist, CoffeeEvent, Venue, VenueStatus } from '../models/types';
import { cache } from '../utils/cache';
import { AppError } from '../utils/AppError';
import { withNormalizedSource } from '../utils/eventSanitizer';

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

  // id first, then slug; null when neither was given so the caller falls through to the list
  private async findByIdOrSlug<T>(
    collection: FirebaseFirestore.CollectionReference,
    params: AdminQueryParams,
    toItem: (id: string, data: FirebaseFirestore.DocumentData) => T
  ): Promise<AdminPaginatedResponse<T> | null> {
    const limit = params.limit ?? 20;
    const single = (item: T | null): AdminPaginatedResponse<T> =>
      item
        ? { data: [item], pagination: { page: 1, limit, total: 1, totalPages: 1 } }
        : { data: [], pagination: { page: 1, limit, total: 0, totalPages: 0 } };

    if (params.id) {
      const doc = await withTimeoutAndRetry(() => collection.doc(params.id!).get());
      return single(doc.exists ? toItem(doc.id, doc.data()!) : null);
    }

    if (params.slug) {
      const snapshot = await withTimeoutAndRetry(() =>
        collection.where('slug', '==', params.slug).limit(1).get()
      );
      return single(snapshot.empty ? null : toItem(snapshot.docs[0].id, snapshot.docs[0].data()));
    }

    return null;
  }

  // Loads all docs for the status (cached), then filters and paginates in memory
  private async listWithCache<T extends { createdAt?: { toMillis?: () => number } }>(
    collection: FirebaseFirestore.CollectionReference,
    kind: string,
    params: { status?: string; search?: string; page?: number; limit?: number },
    toItem: (id: string, data: FirebaseFirestore.DocumentData) => T,
    matchesSearch: (item: T, term: string) => boolean,
    finalize: (item: T) => T = item => item
  ): Promise<AdminPaginatedResponse<T>> {
    const { page, limit, skip } = this.resolvePagination(params);

    // Fetch all docs for the given status, using in-memory cache to reduce Firestore reads
    const cacheKey = params.status ? `admin:${kind}:status:${params.status}` : `admin:${kind}:all`;
    const cacheVersion = cache.version();
    let items = cache.get<T[]>(cacheKey);

    if (!items) {
      let baseQuery: FirebaseFirestore.Query = collection;
      if (params.status) {
        baseQuery = baseQuery.where('status', '==', params.status);
      }

      const snapshot = await withTimeoutAndRetry(() => baseQuery.get());
      items = snapshot.docs.map(doc => toItem(doc.id, doc.data()));

      items.sort((a, b) => {
        const aMs = a.createdAt?.toMillis?.() ?? 0;
        const bMs = b.createdAt?.toMillis?.() ?? 0;
        return bMs - aMs;
      });

      cache.set(cacheKey, items, ADMIN_CACHE_TTL_MINUTES, cacheVersion);
    }

    // Apply search filter in memory (not cached, since search terms vary widely)
    let filtered = items;
    if (params.search) {
      const term = params.search.toLowerCase();
      filtered = items.filter(item => matchesSearch(item, term));
    }

    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    return {
      data: filtered.slice(skip, skip + limit).map(finalize),
      pagination: { page, limit, total, totalPages },
    };
  }

  async getAdminEvents(params: AdminQueryParams): Promise<AdminPaginatedResponse<CoffeeEvent>> {
    this.checkFirebaseConfig();

    const toEvent = (id: string, data: FirebaseFirestore.DocumentData) =>
      ({ id, ...data }) as CoffeeEvent;
    const exact = await this.findByIdOrSlug(this.eventsCollection!, params, (id, data) =>
      withNormalizedSource(toEvent(id, data))
    );
    if (exact) return exact;

    // Normalize after the cache read so cached raw docs are never mutated
    return this.listWithCache(
      this.eventsCollection!,
      'events',
      params,
      toEvent,
      (e, term) => !!e.title?.toLowerCase().includes(term),
      withNormalizedSource
    );
  }

  async getAdminArtists(params: AdminQueryParams): Promise<AdminPaginatedResponse<Artist>> {
    this.checkFirebaseConfig();

    const toArtist = (id: string, data: FirebaseFirestore.DocumentData) =>
      ({ id, ...data }) as Artist;
    const exact = await this.findByIdOrSlug(this.artistsCollection!, params, toArtist);
    if (exact) return exact;

    return this.listWithCache(
      this.artistsCollection!,
      'artists',
      params,
      toArtist,
      (a, term) =>
        !!(
          a.stageName?.toLowerCase().includes(term) ||
          (a.stageNameZh && a.stageNameZh.toLowerCase().includes(term)) ||
          (a.groupNames && a.groupNames.some(g => g.toLowerCase().includes(term))) ||
          (a.realName && a.realName.toLowerCase().includes(term))
        )
    );
  }

  async getAdminVenues(params: AdminVenueQueryParams): Promise<AdminPaginatedResponse<Venue>> {
    this.checkFirebaseConfig();

    return this.listWithCache(
      this.venuesCollection!,
      'venues',
      params,
      // Legacy docs have no tags field; keep the Venue contract (tags is always an array)
      // submission is admin-detail only; keep it out of list responses and this cache
      (id, raw) => {
        const data = { ...raw };
        delete data.submission;
        return { id, tags: [], ...data } as Venue;
      },
      (v, term) => !!v.name?.toLowerCase().includes(term)
    );
  }
}
