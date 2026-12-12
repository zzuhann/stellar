import { db, hasFirebaseConfig } from '../config/firebase';
import { withTimeoutAndRetry } from '../utils/firestoreTimeout';
import {
  Artist,
  CreateArtistData,
  UpdateArtistData,
  ArtistFilterParams,
  AdminArtistUpdate,
  UserSubmissionsArtistsListResponse,
} from '../models/types';
import { Timestamp, Query } from 'firebase-admin/firestore';

type ArtistWithEventCount = Artist & { coffeeEventCount: number };
import { cache } from '../utils/cache';
import {
  sendArtistApprovalEmails,
  sendArtistSubmissionNotification,
  sendArtistRejectionEmails,
  sendArtistExistsEmails,
} from './emailService';
import { UserService } from './userService';
import { EventService } from './eventService';
import { paginateMySubmissions } from '../utils/paginateMySubmissions';
import { AppError } from '../utils/AppError';

export class ArtistService {
  private collection = hasFirebaseConfig && db ? db.collection('artists') : null;
  private userService = new UserService();
  private eventService = new EventService();

  private checkFirebaseConfig() {
    if (!hasFirebaseConfig || !this.collection) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Firebase 問題，請檢查環境變數');
    }
  }

  private invalidateArtistLists(): void {
    cache.delete('artists:approved');
    cache.clearPattern('artists:filters:');
    cache.clearPattern('artists:status:');
    cache.clearPattern('admin:artists:');
  }

  private invalidateArtist(artistId: string, slug?: string): void {
    this.invalidateArtistLists();
    cache.delete(`artist:${artistId}`);
    if (slug) cache.delete(`artist:slug:${slug}`);
  }

  private generateSlugFromName(stageName: string): string {
    return stageName
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
  }

  private async generateUniqueSlug(stageName: string, docId: string): Promise<string> {
    const baseSlug = this.generateSlugFromName(stageName);

    const existing = await withTimeoutAndRetry(() =>
      this.collection.where('slug', '==', baseSlug).limit(1).get()
    );
    if (existing.empty) {
      return baseSlug;
    }

    return `${baseSlug}-${docId.substring(0, 6).toLowerCase()}`;
  }

  async createArtist(
    artistData: CreateArtistData,
    userId: string,
    userEmail: string
  ): Promise<Artist> {
    this.checkFirebaseConfig();

    // 先預先生成 doc ref 以取得 ID，供衝突時用 ID 前 6 碼作為 slug suffix
    const docRef = this.collection.doc();
    const slug = await this.generateUniqueSlug(artistData.stageName, docRef.id);
    const now = Timestamp.now();
    const newArtist = {
      slug,
      stageName: artistData.stageName,
      stageNameZh: artistData.stageNameZh || undefined,
      groupNames:
        artistData.groupNames && artistData.groupNames.length > 0
          ? artistData.groupNames
          : undefined,
      realName: artistData.realName || undefined,
      birthday: artistData.birthday || undefined,
      profileImage: artistData.profileImage || undefined,
      status: 'pending' as const,
      createdBy: userId,
      createdByEmail: userEmail || undefined,
      createdAt: now,
      updatedAt: now,
    };

    await withTimeoutAndRetry(() => docRef.set(newArtist));

    cache.clearPattern('artists:status:pending');
    cache.clearPattern('artists:filters:');
    cache.clearPattern('admin:artists:');

    sendArtistSubmissionNotification(userEmail || undefined, artistData.stageName).catch(err => {
      console.error('[email] artist submission notification error:', err);
    });

    return {
      id: docRef.id,
      ...newArtist,
    };
  }

  async updateArtistStatus(
    artistId: string,
    status: 'approved' | 'rejected' | 'exists',
    reason?: string,
    adminUpdate?: AdminArtistUpdate
  ): Promise<Artist> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(artistId);

    const doc = await withTimeoutAndRetry(() => docRef.get());
    if (!doc.exists) {
      throw new AppError(404, 'ARTIST_NOT_FOUND', `藝人不存在: ${artistId}`);
    }
    const artistData: Artist = { id: doc.id, ...doc.data() } as Artist;

    const updateData: Record<string, unknown> = {
      status,
      updatedAt: Timestamp.now(),
    };

    // 如果是 rejected 且有提供 reason，則加入 rejectedReason
    if (status === 'rejected' && reason) {
      updateData.rejectedReason = reason;
    }
    // 如果是 approved 或 exists，清除之前的 rejectedReason
    else if (status === 'approved' || status === 'exists') {
      updateData.rejectedReason = null;

      if (adminUpdate?.groupNames !== undefined) {
        updateData.groupNames =
          adminUpdate.groupNames && adminUpdate.groupNames.length > 0
            ? adminUpdate.groupNames
            : undefined;
      }
    }

    await withTimeoutAndRetry(() => docRef.update(updateData));

    this.invalidateArtist(artistId, artistData.slug);

    // Status is persisted; send now so later steps failing cannot drop the mail
    if (artistData.createdByEmail) {
      if (status === 'rejected') {
        this.sendRejectionEmailAsync([{ ...artistData, reason: reason ?? '' }]);
      } else if (status === 'exists') {
        this.sendExistsEmailAsync([artistData]);
      }
    }

    // 審核通過時清除熱門藝人快取，因為 getTopArtistsByUpcomingEvents 會過濾 approved 狀態的藝人
    if (status === 'approved') {
      cache.clearPattern('artists:top:');
    }

    if (status === 'approved' && artistData.createdByEmail) {
      this.sendApprovalEmailAsync([artistData]);
    }

    return {
      id: artistId,
      ...updateData,
    } as Artist;
  }

  private sendApprovalEmailAsync(artists: Artist[]): void {
    const getUserDisplayName = async (userId: string): Promise<string | undefined> => {
      const user = await this.userService.getUserById(userId);
      return user?.displayName;
    };

    sendArtistApprovalEmails(artists, getUserDisplayName).catch(err => {
      console.error('Failed to send approval emails:', err);
    });
  }

  // Fire-and-forget so mail never blocks the review response
  private sendRejectionEmailAsync(artists: Array<Artist & { reason: string }>): void {
    sendArtistRejectionEmails(artists, userId => this.userService.isAnonymousUser(userId)).catch(
      err => {
        console.error('Failed to send artist rejection emails:', err);
      }
    );
  }

  // Fire-and-forget so mail never blocks the review response
  private sendExistsEmailAsync(artists: Artist[]): void {
    sendArtistExistsEmails(artists).catch(err => {
      console.error('Failed to send artist exists emails:', err);
    });
  }

  async updateArtist(
    artistId: string,
    artistData: UpdateArtistData,
    userId: string,
    userRole: string
  ): Promise<Artist> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(artistId);

    const doc = await withTimeoutAndRetry(() => docRef.get());

    if (!doc.exists) {
      throw new AppError(404, 'ARTIST_NOT_FOUND', '藝人不存在');
    }

    const existingData = doc.data();

    if (userRole !== 'admin' && existingData?.createdBy !== userId) {
      throw new AppError(403, 'ARTIST_EDIT_FORBIDDEN', '權限不足');
    }

    const updateData: UpdateArtistData & { updatedAt: Timestamp } = {
      ...artistData,
      updatedAt: Timestamp.now(),
    };

    await withTimeoutAndRetry(() =>
      docRef.update(updateData as unknown as Record<string, unknown>)
    );

    this.invalidateArtist(artistId, existingData?.slug);

    return {
      id: artistId,
      ...updateData,
    } as Artist;
  }

  async batchUpdateArtistStatus(
    updates: Array<{
      artistId: string;
      status: 'approved' | 'rejected' | 'exists';
      reason?: string;
      groupNames?: string[];
    }>
  ): Promise<Artist[]> {
    this.checkFirebaseConfig();

    if (updates.length === 0) {
      return [];
    }

    const allArtistDocs = await Promise.all(
      updates.map(u => withTimeoutAndRetry(() => this.collection.doc(u.artistId).get()))
    );

    const missingArtists = allArtistDocs
      .map((doc, index) => (!doc.exists ? updates[index].artistId : null))
      .filter((id): id is string => id !== null);

    if (missingArtists.length > 0) {
      throw new AppError(404, 'ARTIST_NOT_FOUND', `藝人不存在: ${missingArtists.join(', ')}`);
    }

    const allArtistsData: Artist[] = allArtistDocs
      .filter(doc => doc.exists)
      .map(doc => ({ id: doc.id, ...doc.data() }) as Artist);
    const approvedArtistsData = allArtistsData.filter(a =>
      updates.find(u => u.artistId === a.id && u.status === 'approved')
    );

    const batch = db.batch();

    for (const update of updates) {
      const docRef = this.collection.doc(update.artistId);

      const updateData: Record<string, unknown> = {
        status: update.status,
        updatedAt: Timestamp.now(),
      };

      // 如果是 rejected 且有提供 reason，則加入 rejectedReason
      if (update.status === 'rejected' && update.reason) {
        updateData.rejectedReason = update.reason;
      }
      // 如果是 approved 或 exists，清除之前的 rejectedReason
      else if (update.status === 'approved' || update.status === 'exists') {
        updateData.rejectedReason = null;

        if (update.groupNames !== undefined) {
          updateData.groupNames =
            update.groupNames && update.groupNames.length > 0 ? update.groupNames : undefined;
        }
      }

      batch.update(docRef, updateData);
    }

    await withTimeoutAndRetry(() => batch.commit());

    this.invalidateArtistLists();
    cache.delete('artists:pending');
    cache.delete('artists:rejected');

    for (const artist of allArtistsData) {
      cache.delete(`artist:${artist.id}`);
      if (artist.slug) cache.delete(`artist:slug:${artist.slug}`);
    }

    // Batch committed; send now, pairing reasons by id in updates order
    const artistsById = new Map(allArtistsData.map(a => [a.id, a]));
    const rejectedForEmail: Array<Artist & { reason: string }> = [];
    const existsForEmail: Artist[] = [];
    for (const update of updates) {
      const artist = artistsById.get(update.artistId);
      if (!artist?.createdByEmail) continue;
      if (update.status === 'rejected') {
        rejectedForEmail.push({ ...artist, reason: update.reason ?? '' });
      } else if (update.status === 'exists') {
        existsForEmail.push(artist);
      }
    }
    if (rejectedForEmail.length > 0) this.sendRejectionEmailAsync(rejectedForEmail);
    if (existsForEmail.length > 0) this.sendExistsEmailAsync(existsForEmail);

    if (approvedArtistsData.length > 0) {
      this.sendApprovalEmailAsync(approvedArtistsData);
    }

    const results: Artist[] = updates.map(update => ({
      id: update.artistId,
      status: update.status,
      rejectedReason: update.status === 'rejected' ? update.reason || null : null,
      groupNames: update.groupNames || undefined,
      updatedAt: Timestamp.now(),
    })) as Artist[];

    return results;
  }

  async resubmitArtist(artistId: string, userId: string): Promise<Artist> {
    this.checkFirebaseConfig();
    const docRef = this.collection.doc(artistId);

    const doc = await withTimeoutAndRetry(() => docRef.get());

    if (!doc.exists) {
      throw new AppError(404, 'ARTIST_NOT_FOUND', '藝人不存在');
    }

    const existingData = doc.data();

    if (existingData?.createdBy !== userId) {
      throw new AppError(403, 'ARTIST_RESUBMIT_FORBIDDEN', '權限不足: 只能重新送審自己的投稿');
    }

    if (existingData?.status !== 'rejected') {
      throw new AppError(409, 'ARTIST_RESUBMIT_INVALID_STATE', '只能重新送審已拒絕的藝人');
    }

    const updateData = {
      status: 'pending' as const,
      rejectedReason: null, // 清除拒絕原因
      updatedAt: Timestamp.now(),
    };

    await withTimeoutAndRetry(() => docRef.update(updateData));

    cache.delete('artists:pending');
    this.invalidateArtist(artistId, existingData?.slug);

    if (existingData?.createdByEmail) {
      sendArtistSubmissionNotification(existingData.createdByEmail, existingData.stageName).catch(
        err => {
          console.error('[email] artist resubmit notification error:', err);
        }
      );
    }

    return {
      id: artistId,
      ...existingData,
      ...updateData,
    } as Artist;
  }

  async deleteArtist(artistId: string): Promise<void> {
    this.checkFirebaseConfig();

    // 檢查是否有活動使用此藝人，直接讀 artist 的 activeEventIds 陣列
    const artistDoc = await withTimeoutAndRetry(() => this.collection.doc(artistId).get());

    if (!artistDoc.exists) {
      throw new AppError(404, 'ARTIST_NOT_FOUND', '藝人不存在');
    }

    const artistData = artistDoc.data();
    const hasActiveEvents = (artistData?.activeEventIds?.length ?? 0) > 0;

    if (hasActiveEvents) {
      throw new AppError(409, 'ARTIST_HAS_EVENTS', '不能刪除已經有生咖活動的藝人');
    }

    await withTimeoutAndRetry(() => this.collection.doc(artistId).delete());

    this.invalidateArtist(artistId, artistData?.slug);
  }

  async deleteArtistsBatch(ids: string[]): Promise<{ deleted: number }> {
    this.checkFirebaseConfig();

    const deletedIds: string[] = [];
    const deletedSlugs: string[] = [];
    const errors: { id: string; reason: string }[] = [];

    for (const artistId of ids) {
      const artistDoc = await withTimeoutAndRetry(() => this.collection.doc(artistId).get());

      if (!artistDoc.exists) {
        errors.push({ id: artistId, reason: '藝人不存在' });
        continue;
      }

      const artistData = artistDoc.data();
      const hasActiveEvents = (artistData?.activeEventIds?.length ?? 0) > 0;

      if (hasActiveEvents) {
        errors.push({ id: artistId, reason: '不能刪除已經有生咖活動的藝人' });
        continue;
      }

      await withTimeoutAndRetry(() => this.collection.doc(artistId).delete());
      deletedIds.push(artistId);
      if (artistData?.slug) deletedSlugs.push(artistData.slug);
    }

    if (deletedIds.length > 0) {
      // Clear per-artist cache keys
      for (const artistId of deletedIds) {
        cache.delete(`artist:${artistId}`);
      }
      for (const slug of deletedSlugs) {
        cache.delete(`artist:slug:${slug}`);
      }
      // Clear shared caches once
      this.invalidateArtistLists();
    }

    return { deleted: deletedIds.length };
  }

  async getArtistById(slugOrId: string): Promise<Artist | null> {
    this.checkFirebaseConfig();
    const cacheVersion = cache.version();

    const isFirestoreId = /^[a-zA-Z0-9]{20}$/.test(slugOrId);

    if (isFirestoreId) {
      const cacheKey = `artist:${slugOrId}`;
      const cachedResult = cache.get<Artist | null>(cacheKey);
      if (cachedResult !== null) {
        return cachedResult;
      }

      const doc = await withTimeoutAndRetry(() => this.collection.doc(slugOrId).get());

      if (!doc.exists) {
        cache.set(cacheKey, null, 15, cacheVersion);
        return null;
      }

      const artist = { id: doc.id, ...doc.data() } as Artist;
      cache.set(cacheKey, artist, 360, cacheVersion);
      return artist;
    }

    // slug-based lookup
    const slugCacheKey = `artist:slug:${slugOrId}`;
    const cachedBySlug = cache.get<Artist | null>(slugCacheKey);
    if (cachedBySlug !== null) {
      return cachedBySlug;
    }

    const snapshot = await withTimeoutAndRetry(() =>
      this.collection.where('slug', '==', slugOrId).limit(1).get()
    );

    if (snapshot.empty) {
      cache.set(slugCacheKey, null, 15, cacheVersion);
      return null;
    }

    const doc = snapshot.docs[0];
    const artist = { id: doc.id, ...doc.data() } as Artist;

    cache.set(slugCacheKey, artist, 360, cacheVersion);
    cache.set(`artist:${doc.id}`, artist, 360, cacheVersion);

    return artist;
  }

  async getArtistsWithFilters(filters: ArtistFilterParams): Promise<ArtistWithEventCount[]> {
    this.checkFirebaseConfig();

    if (filters.status === 'approved') {
      return this.getApprovedArtistsWithFilters(filters);
    }

    const cacheKey = `artists:filters:${JSON.stringify(filters)}`;
    const cacheVersion = cache.version();
    const cachedResult = cache.get<ArtistWithEventCount[]>(cacheKey);
    if (cachedResult) {
      return cachedResult;
    }

    let query: Query = this.collection;

    if (filters.status) {
      query = query.where('status', '==', filters.status);
    }

    if (filters.createdBy) {
      query = query.where('createdBy', '==', filters.createdBy);
    }

    const snapshot = await withTimeoutAndRetry(() => query.get());
    const artists = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }) as Artist);

    const sortedArtists = this.filterAndSort(artists, filters);
    cache.set(cacheKey, sortedArtists, 240, cacheVersion);

    return sortedArtists;
  }

  private async getApprovedArtistsWithFilters(
    filters: ArtistFilterParams
  ): Promise<ArtistWithEventCount[]> {
    const cacheVersion = cache.version();
    let approvedArtists = cache.get<Artist[]>('artists:approved');

    if (!approvedArtists) {
      const snapshot = await withTimeoutAndRetry(() =>
        this.collection.where('status', '==', 'approved').orderBy('stageName', 'asc').get()
      );

      approvedArtists = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }) as Artist);

      cache.set('artists:approved', approvedArtists, 1440, cacheVersion);
    }

    return this.filterAndSort(approvedArtists, filters);
  }

  private filterAndSort(artists: Artist[], filters: ArtistFilterParams): ArtistWithEventCount[] {
    const withCount: ArtistWithEventCount[] = this.filterArtistsInMemory(artists, filters).map(
      artist => ({ ...artist, coffeeEventCount: artist.activeEventIds?.length ?? 0 })
    );
    return this.sortArtists(withCount, filters.sortBy, filters.sortOrder) as ArtistWithEventCount[];
  }

  private filterArtistsInMemory(artists: Artist[], filters: ArtistFilterParams): Artist[] {
    let result = [...artists];

    if (filters.createdBy) {
      result = result.filter(artist => artist.createdBy === filters.createdBy);
    }

    if (filters.birthdayWeek) {
      result = this.filterByBirthdayWeek(result, filters.birthdayWeek);
    }

    if (filters.search) {
      // Keep any script's letters (Hangul, kana...) so non-Latin/CJK queries don't normalize to ''
      const normalizeString = (str: string) => str.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      const searchTerm = normalizeString(filters.search);
      // '' would match every artist via includes('')
      if (!searchTerm) return [];
      result = result.filter(
        artist =>
          normalizeString(artist.stageName).includes(searchTerm) ||
          (artist.stageNameZh && normalizeString(artist.stageNameZh).includes(searchTerm)) ||
          (artist.groupNames &&
            artist.groupNames.some(name => normalizeString(name).includes(searchTerm))) ||
          (artist.realName && normalizeString(artist.realName).includes(searchTerm))
      );
    }

    return result;
  }

  private filterByBirthdayWeek(
    artists: Artist[],
    birthdayWeek: { startDate: string; endDate: string }
  ): Artist[] {
    return artists.filter(artist => {
      if (!artist.birthday) return false;

      const queryYear = new Date(birthdayWeek.startDate).getFullYear();
      const [, month, day] = artist.birthday.split('-');
      const birthdayInQueryYear = `${queryYear}-${month}-${day}`;

      return (
        birthdayInQueryYear >= birthdayWeek.startDate && birthdayInQueryYear <= birthdayWeek.endDate
      );
    });
  }

  private sortArtists(
    artists: Artist[],
    sortBy?: 'stageName' | 'coffeeEventCount' | 'createdAt' | 'birthday',
    sortOrder: 'asc' | 'desc' = 'desc'
  ): Artist[] {
    if (!sortBy) {
      return this.sortByBirthday(artists, 'asc');
    }

    if (sortBy === 'birthday') {
      return this.sortByBirthday(artists, sortOrder);
    }

    if (sortBy === 'coffeeEventCount') {
      return [...artists].sort((a, b) => {
        const aCount = (a as unknown as ArtistWithEventCount).coffeeEventCount ?? 0;
        const bCount = (b as unknown as ArtistWithEventCount).coffeeEventCount ?? 0;

        if (aCount !== bCount) {
          return sortOrder === 'desc' ? bCount - aCount : aCount - bCount;
        }

        return this.compareBirthday(a, b, 'asc');
      });
    }

    return [...artists].sort((a, b) => {
      let comparison = 0;

      switch (sortBy) {
        case 'stageName':
          comparison = a.stageName.localeCompare(b.stageName);
          break;
        case 'createdAt':
          comparison = a.createdAt.toMillis() - b.createdAt.toMillis();
          break;
        default:
          comparison = a.stageName.localeCompare(b.stageName);
      }

      return sortOrder === 'desc' ? -comparison : comparison;
    });
  }

  private sortByBirthday(artists: Artist[], sortOrder: 'asc' | 'desc' = 'asc'): Artist[] {
    return [...artists].sort((a, b) => this.compareBirthday(a, b, sortOrder));
  }

  private compareBirthday(a: Artist, b: Artist, sortOrder: 'asc' | 'desc'): number {
    if (a.birthday && !b.birthday) return -1;
    if (!a.birthday && b.birthday) return 1;
    if (!a.birthday || !b.birthday) return a.stageName.localeCompare(b.stageName);

    const [, aMonth, aDay] = a.birthday.split('-').map(Number);
    const [, bMonth, bDay] = b.birthday.split('-').map(Number);
    const comparison = aMonth * 100 + aDay - (bMonth * 100 + bDay);
    return sortOrder === 'desc' ? -comparison : comparison;
  }

  /** 分頁取得當前用戶投稿藝人（與 getFavorites 相同 page/limit 語意） */
  async getUserSubmittedArtistsPaginated(
    userId: string,
    page = 1,
    limit = 20
  ): Promise<UserSubmissionsArtistsListResponse> {
    this.checkFirebaseConfig();

    const snapshot = await withTimeoutAndRetry(() =>
      this.collection.where('createdBy', '==', userId).get()
    );

    const artists = snapshot.docs.map(
      doc =>
        ({
          id: doc.id,
          ...doc.data(),
        }) as Artist
    );

    const { items, summary, pagination } = paginateMySubmissions(artists, page, limit, a =>
      a.createdAt.toMillis()
    );
    return { artists: items, summary, pagination };
  }

  /** Artists with the most upcoming (not ended) events; limit defaults to 10 */
  async getTopArtistsByUpcomingEvents(
    limit = 10
  ): Promise<Array<Artist & { upcomingEventCount: number }>> {
    this.checkFirebaseConfig();

    const safeLimit = Math.min(Math.max(1, limit), 50);
    const cacheKey = `artists:top:${safeLimit}`;

    const cacheVersion = cache.version();
    const cachedResult = cache.get<Array<Artist & { upcomingEventCount: number }>>(cacheKey);
    if (cachedResult) {
      return cachedResult;
    }

    // Shared 24h base cache: approved, not ended, corrupted datetimes already dropped.
    const upcomingEvents = await this.eventService.getApprovedActiveEventsBase();

    const artistEventCount = new Map<string, number>();
    for (const event of upcomingEvents) {
      if (event.artists && Array.isArray(event.artists)) {
        for (const artist of event.artists) {
          const currentCount = artistEventCount.get(artist.id) || 0;
          artistEventCount.set(artist.id, currentCount + 1);
        }
      }
    }

    const sortedArtistIds = Array.from(artistEventCount.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, safeLimit)
      .map(([id]) => id);

    if (sortedArtistIds.length === 0) {
      cache.set(cacheKey, [], 360, cacheVersion); // 6 小時快取
      return [];
    }

    const artistDocs = await Promise.all(
      sortedArtistIds.map(id => withTimeoutAndRetry(() => this.collection.doc(id).get()))
    );

    const result: Array<Artist & { upcomingEventCount: number }> = [];
    for (const doc of artistDocs) {
      if (doc.exists) {
        const artist = { id: doc.id, ...doc.data() } as Artist;
        if (artist.status === 'approved') {
          result.push({
            ...artist,
            upcomingEventCount: artistEventCount.get(doc.id) || 0,
          });
        }
      }
    }

    // 依照活動數量重新排序（因為過濾掉非 approved 藝人可能影響順序）
    result.sort((a, b) => b.upcomingEventCount - a.upcomingEventCount);

    cache.set(cacheKey, result, 360, cacheVersion);

    return result;
  }
}
