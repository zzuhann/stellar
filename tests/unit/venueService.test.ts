import { VenueService } from '../../src/services/venueService';
import { AdminService } from '../../src/services/adminService';
import { cache } from '../../src/utils/cache';
import { CapacityRange, Venue, VenueStatus } from '../../src/models/types';

const mockDelete = jest.fn();
const mockGet = jest.fn();
const mockUpdate = jest.fn();
const mockSet = jest.fn();
const mockDocRef = {
  id: 'venue-1',
  get: mockGet,
  delete: mockDelete,
  update: mockUpdate,
  set: mockSet,
};

const mockCollectionGet = jest.fn();
const mockWhere = jest.fn();

jest.mock('../../src/config/firebase', () => ({
  hasFirebaseConfig: true,
  db: {
    collection: jest.fn(),
    getAll: jest.fn(),
    runTransaction: jest.fn(),
  },
}));

jest.mock('../../src/utils/firestoreTimeout', () => ({
  withTimeoutAndRetry: jest.fn((fn: () => unknown) => fn()),
}));

describe('VenueService.createVenueSubmission', () => {
  it('TC-080（service 層）呼叫端夾帶正式欄位也不寫入', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({ doc: jest.fn(() => mockDocRef) });
    mockSet.mockResolvedValue(undefined);

    await new VenueService().createVenueSubmission({
      name: '測試場地',
      address: '台北市測試路 1 號',
      region: '台北',
      capacityRange: '20-40',
      preferredContact: 'instagram',
      coverPhoto: 'https://example.com/cover.jpg',
      socialMedia: { instagram: 'venue' },
      tags: [{ slug: 'free_venue' }],
      sourceLinks: ['https://a.com'],
      equipmentNote: '投影機',
      infoUpdatedOn: '2026-10-15',
      calendarUrl: 'https://calendar.example.com',
    } as never);

    expect(mockSet.mock.calls[0][0]).toMatchObject({
      tags: [],
      sourceLinks: [],
      equipmentNote: '',
      infoUpdatedOn: null,
      calendarUrl: null,
      status: 'pending',
    });
  });
});

describe('VenueService.createVenue', () => {
  it('pending 場地不清公開列表 cache，但清除 admin cache', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({ doc: jest.fn(() => mockDocRef) });
    mockSet.mockResolvedValue(undefined);
    const deleteSpy = jest.spyOn(cache, 'delete');
    const clearPatternSpy = jest.spyOn(cache, 'clearPattern');

    await new VenueService().createVenue({
      name: '測試場地',
      address: '台北市測試路 1 號',
      region: '台北',
      capacityRange: '20-40',
      preferredContact: 'instagram',
      coverPhoto: 'https://example.com/cover.jpg',
      socialMedia: { instagram: 'venue' },
    });

    expect(deleteSpy).not.toHaveBeenCalledWith('venues:all');
    expect(clearPatternSpy).toHaveBeenCalledWith('admin:venues:');
    deleteSpy.mockRestore();
    clearPatternSpy.mockRestore();
  });
});

describe('VenueService.permanentDeleteVenue', () => {
  let service: VenueService;

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({
      doc: jest.fn(() => mockDocRef),
    });
    service = new VenueService();
  });

  it('場地不存在 → not_found', async () => {
    mockGet.mockResolvedValue({ exists: false });
    await expect(service.permanentDeleteVenue('venue-123')).resolves.toBe('not_found');
  });

  it('有關聯活動 → has_events，不呼叫 Firestore delete', async () => {
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ eventRefs: [{ id: 'event-1' }] }),
    });
    await expect(service.permanentDeleteVenue('venue-123')).resolves.toBe('has_events');
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('無關聯活動 → deleted，呼叫 Firestore delete', async () => {
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ eventRefs: [] }),
    });
    mockDelete.mockResolvedValue(undefined);
    await expect(service.permanentDeleteVenue('venue-123')).resolves.toBe('deleted');
    expect(mockDelete).toHaveBeenCalledTimes(1);
  });
});

describe('VenueService.updateVenue 不改 placeId 與座標', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({ doc: jest.fn(() => mockDocRef) });
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ placeId: 'ChIJold', lat: 25, lng: 121 }),
    });
    mockUpdate.mockResolvedValue(undefined);
  });

  it('body 夾帶 placeId、lat、lng 時，寫入內容不含這三個欄位', async () => {
    const data = { name: '新名稱', placeId: 'ChIJnew', lat: 1, lng: 2 };
    await new VenueService().updateVenue('venue-1', data as never);

    const written = mockUpdate.mock.calls[0][0];
    expect(written.name).toBe('新名稱');
    expect(written).not.toHaveProperty('placeId');
    expect(written).not.toHaveProperty('lat');
    expect(written).not.toHaveProperty('lng');
  });

  it('一般欄位照常寫入', async () => {
    await new VenueService().updateVenue('venue-1', { description: '說明' });

    expect(mockUpdate.mock.calls[0][0]).toMatchObject({ description: '說明' });
  });
});

describe('VenueService.batchReview', () => {
  let service: VenueService;

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockImplementation((name: string) => {
      if (name === 'coffeeEvents') {
        return {
          where: mockWhere,
          doc: jest.fn(() => mockDocRef),
        };
      }
      return {
        doc: jest.fn(() => mockDocRef),
        where: mockWhere,
      };
    });
    mockWhere.mockReturnValue({ get: mockCollectionGet });
    (firebase.db.runTransaction as jest.Mock).mockImplementation(
      async (fn: (tx: unknown) => Promise<void>) => {
        const tx = { get: jest.fn(), update: jest.fn() };
        await fn(tx);
      }
    );
    service = new VenueService();
  });

  it('非 pending 的場地跳過，processed = 0', async () => {
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ status: 'active', placeId: 'place-1' }),
    });

    const result = await service.batchReview([{ venueId: 'v1', status: 'active' }]);
    expect(result).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('場地不存在跳過，processed = 0', async () => {
    mockGet.mockResolvedValue({ exists: false });

    const result = await service.batchReview([{ venueId: 'v1', status: 'active' }]);
    expect(result).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('pending → rejected，不觸發 onVenueApproved，processed = 1', async () => {
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ status: 'pending', placeId: 'place-1' }),
    });
    mockUpdate.mockResolvedValue(undefined);
    // onVenueApproved should NOT be triggered; mockCollectionGet should not be called
    mockCollectionGet.mockResolvedValue({ docs: [] });

    const result = await service.batchReview([{ venueId: 'v1', status: 'rejected' }]);
    expect(result).toBe(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockCollectionGet).not.toHaveBeenCalled();
  });

  it('pending → active，觸發 onVenueApproved，processed = 1', async () => {
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ status: 'pending', placeId: 'place-1' }),
    });
    mockUpdate.mockResolvedValue(undefined);
    // onVenueApproved queries coffeeEvents
    mockCollectionGet.mockResolvedValue({ docs: [] });

    const result = await service.batchReview([{ venueId: 'v1', status: 'active' }]);
    expect(result).toBe(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockCollectionGet).toHaveBeenCalledTimes(1);
  });

  it('pending → active 但 placeId 為空，不呼叫 coffeeEvents 查詢', async () => {
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ status: 'pending', placeId: '' }),
    });
    mockUpdate.mockResolvedValue(undefined);

    const result = await service.batchReview([{ venueId: 'v1', status: 'active' }]);
    expect(result).toBe(1);
    expect(mockCollectionGet).not.toHaveBeenCalled();
  });

  it('混合更新：2 pending + 1 active → processed = 2', async () => {
    mockGet
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ status: 'pending', placeId: '' }),
      })
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ status: 'active', placeId: 'place-2' }),
      })
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({ status: 'pending', placeId: '' }),
      });
    mockUpdate.mockResolvedValue(undefined);

    const result = await service.batchReview([
      { venueId: 'v1', status: 'active' },
      { venueId: 'v2', status: 'active' }, // status is active, should be skipped
      { venueId: 'v3', status: 'rejected' },
    ]);
    expect(result).toBe(2);
  });
});

describe('VenueService.batchStatus', () => {
  let service: VenueService;

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({
      doc: jest.fn(() => mockDocRef),
    });
    service = new VenueService();
  });

  it('場地不存在跳過，processed = 0', async () => {
    mockGet.mockResolvedValue({ exists: false });

    const result = await service.batchStatus([{ venueId: 'v1', status: 'inactive' }]);
    expect(result).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('場地存在 → 更新 status，processed = 1', async () => {
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ status: 'active' }),
    });
    mockUpdate.mockResolvedValue(undefined);

    const result = await service.batchStatus([{ venueId: 'v1', status: 'inactive' }]);
    expect(result).toBe(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it('多筆更新，全部存在 → processed = 3', async () => {
    mockGet.mockResolvedValue({
      exists: true,
      data: () => ({ status: 'active' }),
    });
    mockUpdate.mockResolvedValue(undefined);

    const result = await service.batchStatus([
      { venueId: 'v1', status: 'inactive' },
      { venueId: 'v2', status: 'active' },
      { venueId: 'v3', status: 'inactive' },
    ]);
    expect(result).toBe(3);
    expect(mockUpdate).toHaveBeenCalledTimes(3);
  });
});

describe('VenueService.getVenues random sampling', () => {
  const venues = Array.from({ length: 12 }, (_, index) => ({
    id: `venue-${index + 1}`,
    name: `場地 ${index + 1}`,
    address: '台北市測試路 1 號',
    region: index < 5 ? '台北' : '新北',
    lat: 25,
    lng: 121,
    nearestMrt: '',
    mrtWalkMinutes: null,
    capacityRange: '20-40' as const,
    eventCount: index,
    coverPhoto: '',
    otherPhotos: [],
    description: '',
    hostTags: [],
    status: (index === 11 ? 'inactive' : 'active') as 'active' | 'inactive',
  }));

  let getWithLockSpy: jest.SpyInstance;
  let randomSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({});
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);
    randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    getWithLockSpy.mockRestore();
    randomSpy.mockRestore();
  });

  it('只從 active 場地抽出指定數量，且不重複', async () => {
    const result = (await new VenueService().getVenues({ sort: 'random', limit: 10 })) as Venue[];

    expect(result).toHaveLength(10);
    expect(new Set(result.map(venue => venue.id)).size).toBe(10);
    expect(result.every(venue => venue.status === 'active')).toBe(true);
  });

  it('符合條件的場地不足 limit 時回傳全部', async () => {
    const result = (await new VenueService().getVenues({
      region: ['台北'],
      sort: 'random',
      limit: 10,
    })) as Venue[];

    expect(result.map(venue => venue.id)).toEqual([
      'venue-1',
      'venue-2',
      'venue-3',
      'venue-4',
      'venue-5',
    ]);
  });

  it('每次 request 都重新執行抽樣，同時重用 venues:all cache', async () => {
    const service = new VenueService();

    await service.getVenues({ sort: 'random', limit: 10 });
    await service.getVenues({ sort: 'random', limit: 10 });

    expect(randomSpy).toHaveBeenCalledTimes(20);
    expect(getWithLockSpy).toHaveBeenCalledTimes(2);
    expect(getWithLockSpy).toHaveBeenCalledWith('venues:all', expect.any(Function), 1440);
  });

  it('random 模式套用 search 後才抽樣，回應形狀不變（不含 pagination）', async () => {
    const service = new VenueService();

    const result = await service.getVenues({ search: '場地', sort: 'random', limit: 10 });

    // fixture 的名稱都是「場地 N」，全部符合 search（11 筆 active），抽樣後仍受 limit 限制
    expect(Array.isArray(result)).toBe(true);
    expect(result as unknown[]).toHaveLength(10);
    expect(result).not.toHaveProperty('pagination');
  });
});

type VenueFixture = Omit<Venue, 'capacityRange' | 'status'> & {
  capacityRange: CapacityRange;
  status: VenueStatus;
};

const buildVenue = (overrides: Partial<VenueFixture>): VenueFixture => ({
  ...makeBaseVenue(),
  ...overrides,
});

function makeBaseVenue(): VenueFixture {
  return {
    id: 'venue-base',
    name: '',
    address: '台北市測試路 1 號',
    region: '台北',
    lat: 25,
    lng: 121,
    nearestMrt: '',
    mrtWalkMinutes: null,
    transitStops: null,
    capacityRange: '20-40',
    eventCount: 0,
    coverPhoto: '',
    otherPhotos: [],
    description: '',
    hostTags: [],
    tags: [],
    status: 'active',
  };
}

describe('VenueService.getVenues — search 正規化比對', () => {
  const venues = [
    buildVenue({ id: 'v-abc', name: 'ABC Mart', region: '台北' }),
    buildVenue({ id: 'v-scoups', name: 'S.Coups', region: '新北' }),
    buildVenue({ id: 'v-other', name: '測試場地', region: '台北' }),
  ];

  let getWithLockSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({});
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);
  });

  afterEach(() => {
    getWithLockSpy.mockRestore();
  });

  it('search=abcmart 比對到名稱為 ABC Mart 的場地（空白被忽略）', async () => {
    const result = await new VenueService().getVenues({ search: 'abcmart' });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['v-abc']);
  });

  it('search=scoups 比對到名稱為 S.Coups 的場地（標點被忽略）', async () => {
    const result = await new VenueService().getVenues({ search: 'scoups' });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['v-scoups']);
  });

  it('search 不分大小寫（SCOUPS / scoups 結果相同）', async () => {
    const upper = await new VenueService().getVenues({ search: 'SCOUPS' });
    const lower = await new VenueService().getVenues({ search: 'scoups' });
    if (Array.isArray(upper) || Array.isArray(lower)) throw new Error('expected paginated result');
    expect(upper.venues.map(v => v.id)).toEqual(lower.venues.map(v => v.id));
  });

  it('search 為空字串時不套用搜尋 filter', async () => {
    const result = await new VenueService().getVenues({ search: '' });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues).toHaveLength(3);
  });

  it('search 未帶時不套用搜尋 filter', async () => {
    const result = await new VenueService().getVenues({});
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues).toHaveLength(3);
  });

  it('search 沒有任何場地符合時，回傳空陣列與 total/totalPages 為 0', async () => {
    const result = await new VenueService().getVenues({ search: '完全不存在的關鍵字xyz' });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues).toEqual([]);
    expect(result.pagination.total).toBe(0);
    expect(result.pagination.totalPages).toBe(0);
  });

  // TC-003 / TC-004：正規化後為空字串時 includes('') 永遠成立，必須回空結果而非全部
  it.each(['!!!', '🎂', '  ', '-_-'])(
    'TC-003/004：search=%j 正規化後為空，回空結果且不拋錯',
    async search => {
      const result = await new VenueService().getVenues({ search, limit: 3 });
      if (Array.isArray(result)) throw new Error('expected paginated result');
      expect(result.venues).toEqual([]);
      expect(result.pagination.total).toBe(0);
    }
  );

  it('TC-001：未帶 status 時，名稱符合的 pending/inactive/rejected 場地不會被搜到', async () => {
    getWithLockSpy.mockResolvedValue([
      buildVenue({ id: 'v-a', name: 'Lumi Lab', status: 'active' }),
      buildVenue({ id: 'v-p', name: 'Lumi Lab 2', status: 'pending' }),
      buildVenue({ id: 'v-i', name: 'Lumi Lab 3', status: 'inactive' }),
      buildVenue({ id: 'v-r', name: 'Lumi Lab 4', status: 'rejected' }),
    ]);
    const result = await new VenueService().getVenues({ search: 'lumi lab' });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['v-a']);
  });
});

describe('VenueService.getVenues — filter 交集', () => {
  const venues = [
    buildVenue({ id: 'v1', name: 'ABC Mart', region: '台北', capacityRange: '20-40' }),
    buildVenue({ id: 'v2', name: 'ABC Cafe', region: '台北', capacityRange: '40-60' }),
    buildVenue({ id: 'v3', name: 'ABC Studio', region: '新北', capacityRange: '20-40' }),
    buildVenue({ id: 'v4', name: '其他場地', region: '台北', capacityRange: '20-40' }),
  ];

  let getWithLockSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({});
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);
  });

  afterEach(() => {
    getWithLockSpy.mockRestore();
  });

  it('region + capacityRange + search 同時帶入時為交集，非聯集', async () => {
    const result = await new VenueService().getVenues({
      region: ['台北'],
      capacityRange: '20-40',
      search: 'abc',
    });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['v1']);
  });

  it('只帶 capacityRange（不帶 region）時，僅套用容納人數 filter', async () => {
    const result = await new VenueService().getVenues({ capacityRange: '20-40' });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id).sort()).toEqual(['v1', 'v3', 'v4']);
  });

  it('疊加後結果為 0 筆時，pagination.total 為 0', async () => {
    const result = await new VenueService().getVenues({
      region: ['新北'],
      capacityRange: '40-60',
    });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues).toEqual([]);
    expect(result.pagination.total).toBe(0);
  });
});

describe('VenueService.getVenues — 分頁', () => {
  const venues = Array.from({ length: 25 }, (_, index) =>
    buildVenue({ id: `venue-${index + 1}`, name: `場地 ${index + 1}` })
  );

  let getWithLockSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({});
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);
  });

  afterEach(() => {
    getWithLockSpy.mockRestore();
  });

  it('25 筆、limit=20 時，第 1 頁回 20 筆、totalPages=2', async () => {
    const result = await new VenueService().getVenues({ page: 1, limit: 20 });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues).toHaveLength(20);
    expect(result.pagination).toEqual({ page: 1, limit: 20, total: 25, totalPages: 2 });
  });

  it('25 筆、limit=20 時，第 2 頁回 5 筆', async () => {
    const result = await new VenueService().getVenues({ page: 2, limit: 20 });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues).toHaveLength(5);
    expect(result.pagination.totalPages).toBe(2);
  });

  it('page 超過 totalPages 時回傳空陣列，pagination.page 仍回傳請求值', async () => {
    const result = await new VenueService().getVenues({ page: 99, limit: 20 });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues).toEqual([]);
    expect(result.pagination.page).toBe(99);
  });

  it.each([0, -1])('page 為非正整數（%s）時 fallback 為 1', async page => {
    const result = await new VenueService().getVenues({ page, limit: 20 });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.pagination.page).toBe(1);
  });

  it('limit 未帶時 fallback 為預設值 20', async () => {
    const result = await new VenueService().getVenues({ page: 1 });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.pagination.limit).toBe(20);
    expect(result.venues).toHaveLength(20);
  });

  it('不帶 page/limit 時，行為等同 page=1&limit=20', async () => {
    const result = await new VenueService().getVenues({});
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.pagination).toEqual({ page: 1, limit: 20, total: 25, totalPages: 2 });
    expect(result.venues).toHaveLength(20);
  });

  it('同一批 filter 條件下的多次 request 不重複打 Firestore，只在記憶體中重新 filter/分頁', async () => {
    const service = new VenueService();
    await service.getVenues({ page: 1, limit: 20 });
    await service.getVenues({ page: 2, limit: 20 });

    expect(getWithLockSpy).toHaveBeenCalledTimes(2);
    expect(getWithLockSpy).toHaveBeenCalledWith('venues:all', expect.any(Function), 1440);
  });
});

// --- Phase 2.8 場地綜合排序 -------------------------------------------------

type ScoredVenueFixture = Omit<VenueFixture, 'createdAt'> & {
  compositeScore: number;
  createdAt?: { toMillis: () => number };
};

const buildScoredVenue = (overrides: Partial<ScoredVenueFixture>): ScoredVenueFixture => ({
  ...makeBaseVenue(),
  compositeScore: 0,
  ...overrides,
});

describe('VenueService.getVenues — composite 排序 tie-break', () => {
  let getWithLockSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({});
  });

  afterEach(() => {
    getWithLockSpy.mockRestore();
  });

  it('compositeScore 相同時，依 createdAt desc 排序（較新上架排前面）', async () => {
    const venues = [
      buildScoredVenue({ id: 'old', compositeScore: 0.5, createdAt: { toMillis: () => 1000 } }),
      buildScoredVenue({ id: 'new', compositeScore: 0.5, createdAt: { toMillis: () => 2000 } }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({});
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['new', 'old']);
  });

  it('compositeScore 與 createdAt 皆相同（理論邊界）時，依 id 排序，確保排序具決定性', async () => {
    const venues = [
      buildScoredVenue({ id: 'b', compositeScore: 0.5, createdAt: { toMillis: () => 1000 } }),
      buildScoredVenue({ id: 'a', compositeScore: 0.5, createdAt: { toMillis: () => 1000 } }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({});
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['a', 'b']);
  });

  it('三筆以上同分同 createdAt 場地跨分頁查詢（limit=1）時，不因排序不穩定而重複或漏出資料', async () => {
    const venues = ['c', 'a', 'b'].map(id =>
      buildScoredVenue({ id, compositeScore: 0.5, createdAt: { toMillis: () => 1000 } })
    );
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const service = new VenueService();
    const page1 = await service.getVenues({ limit: 1, page: 1 });
    const page2 = await service.getVenues({ limit: 1, page: 2 });
    const page3 = await service.getVenues({ limit: 1, page: 3 });
    if (Array.isArray(page1) || Array.isArray(page2) || Array.isArray(page3)) {
      throw new Error('expected paginated result');
    }

    const ids = [...page1.venues, ...page2.venues, ...page3.venues].map(v => v.id);
    expect(ids).toEqual(['a', 'b', 'c']); // id asc tie-break：跨頁不重複、不遺漏
  });

  it('getVenues() 回傳的每筆 venue 物件不含 compositeScore 欄位', async () => {
    const venues = [buildScoredVenue({ id: 'v1', compositeScore: 0.7 })];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({});
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues[0]).not.toHaveProperty('compositeScore');
  });
});

describe('VenueService.getVenues — sort 參數與 fallback', () => {
  let getWithLockSpy: jest.SpyInstance;

  const venues = [
    buildScoredVenue({
      id: 'low',
      compositeScore: 0.2,
      eventCount: 5,
      name: 'B',
      createdAt: { toMillis: () => 1000 },
    }),
    buildScoredVenue({
      id: 'high',
      compositeScore: 0.8,
      eventCount: 1,
      name: 'A',
      createdAt: { toMillis: () => 2000 },
    }),
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({});
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);
  });

  afterEach(() => {
    getWithLockSpy.mockRestore();
  });

  it('未帶 sort 參數時，排序結果等同 sort=composite（新預設）', async () => {
    const withoutSort = await new VenueService().getVenues({});
    const withComposite = await new VenueService().getVenues({ sort: 'composite' });
    if (Array.isArray(withoutSort) || Array.isArray(withComposite)) {
      throw new Error('expected paginated result');
    }
    expect(withoutSort.venues.map(v => v.id)).toEqual(['high', 'low']); // compositeScore 0.8 > 0.2
    expect(withoutSort.venues.map(v => v.id)).toEqual(withComposite.venues.map(v => v.id));
  });

  it('sort=eventCount 明確指定時，維持 fetchAll() 既有的 eventCount desc 自然順序，不受 compositeScore 影響', async () => {
    // fetchAll() 底層用 Firestore orderBy('eventCount','desc')，這裡 fixture 陣列順序
    // 本身就代表該自然順序（'low' eventCount=5 在前，'high' eventCount=1 在後）
    const result = await new VenueService().getVenues({ sort: 'eventCount' });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['low', 'high']);
  });

  it('sort=newest 行為與現況不變，不受 composite 分支影響', async () => {
    const result = await new VenueService().getVenues({ sort: 'newest' });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['high', 'low']); // createdAt desc: 2000 > 1000
  });

  it('sort=random 行為與現況不變，不受本次改動影響（不含 pagination）', async () => {
    const result = await new VenueService().getVenues({ sort: 'random', limit: 2 });
    expect(Array.isArray(result)).toBe(true);
    expect(result).not.toHaveProperty('pagination');
  });

  it('sort=composite 與 region/page/limit 疊加使用時，先完成 filter 再套用綜合排序，分頁結果正確', async () => {
    const mixedVenues = [
      buildScoredVenue({ id: 'v1', region: '台北', compositeScore: 0.9 }),
      buildScoredVenue({ id: 'v2', region: '新北', compositeScore: 0.95 }),
      buildScoredVenue({ id: 'v3', region: '台北', compositeScore: 0.1 }),
    ];
    getWithLockSpy.mockResolvedValue(mixedVenues);

    const result = await new VenueService().getVenues({
      region: ['台北'],
      sort: 'composite',
      limit: 1,
      page: 1,
    });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    // v2 是新北，被 region filter 排除；台北中 v1(0.9) > v3(0.1)
    expect(result.venues.map(v => v.id)).toEqual(['v1']);
    expect(result.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
  });
});

describe('VenueService.getVenues — fetchAll 效能設計與 cold start（避免 N+1）', () => {
  let service: VenueService;
  const mockVenuesGet = jest.fn();
  const mockViewsGet = jest.fn();

  const fakeTimestamp = (ms: number) => ({ toMillis: () => ms, toDate: () => new Date(ms) });
  const venueDoc = (id: string, data: Record<string, unknown>) => ({ id, data: () => data });

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockImplementation((name: string) => {
      if (name === 'venueViewDaily') {
        return { where: jest.fn().mockReturnValue({ get: mockViewsGet }) };
      }
      return { orderBy: jest.fn().mockReturnValue({ get: mockVenuesGet }) };
    });
    (firebase.db.getAll as jest.Mock).mockResolvedValue([]);
    mockViewsGet.mockResolvedValue({ docs: [] });
    mockVenuesGet.mockResolvedValue({ docs: [] });
    service = new VenueService();
  });

  it('活躍週數計算對 eventRefs 使用單次 db.getAll batch get，不逐場地個別查詢（呼叫次數與場地數無關）', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    const venues = Array.from({ length: 5 }, (_, i) =>
      venueDoc(`v${i}`, {
        name: `場地${i}`,
        status: 'active',
        eventCount: 0,
        eventRefs: [{ id: `event-${i}` }],
        createdAt: fakeTimestamp(0),
      })
    );
    mockVenuesGet.mockResolvedValue({ docs: venues });

    await service.getVenues({});

    expect(firebase.db.getAll).toHaveBeenCalledTimes(1);
  });

  it('瀏覽數聚合使用單一 venueViewDaily range query，呼叫次數固定為 1 次，不隨場地數增加', async () => {
    const venues = Array.from({ length: 8 }, (_, i) =>
      venueDoc(`v${i}`, { name: `場地${i}`, status: 'active', eventCount: 0, eventRefs: [] })
    );
    mockVenuesGet.mockResolvedValue({ docs: venues });

    await service.getVenues({});

    expect(mockViewsGet).toHaveBeenCalledTimes(1);
  });

  it('venues:all cache 有效期間內，重複呼叫不重新觸發活躍週數 batch get 或瀏覽數 query', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    const venues = [
      venueDoc('v1', {
        name: '場地1',
        status: 'active',
        eventCount: 0,
        eventRefs: [{ id: 'event-1' }],
        createdAt: fakeTimestamp(0),
      }),
    ];
    mockVenuesGet.mockResolvedValue({ docs: venues });

    await service.getVenues({});
    await service.getVenues({ page: 2 });

    expect(mockVenuesGet).toHaveBeenCalledTimes(1);
    expect(firebase.db.getAll).toHaveBeenCalledTimes(1);
    expect(mockViewsGet).toHaveBeenCalledTimes(1);
  });

  it('venueViewDaily 為空（cold start）時，viewScore 一律為 0，不 fallback 到 viewCount 累計數，且不報錯', async () => {
    const venues = [
      venueDoc('v-high-viewcount', {
        name: '高 viewCount 但無 daily bucket',
        status: 'active',
        eventCount: 0,
        eventRefs: [],
        viewCount: 99999, // 不應被拿來當 fallback
        createdAt: fakeTimestamp(1000),
      }),
      venueDoc('v-newer', {
        name: '較新場地，viewCount 為 0',
        status: 'active',
        eventCount: 0,
        eventRefs: [],
        viewCount: 0,
        createdAt: fakeTimestamp(2000),
      }),
    ];
    mockVenuesGet.mockResolvedValue({ docs: venues });
    mockViewsGet.mockResolvedValue({ docs: [] }); // cold start

    const result = await service.getVenues({});
    if (Array.isArray(result)) throw new Error('expected paginated result');

    // 若錯誤地 fallback 到 viewCount，'v-high-viewcount' 分數會遠高於 'v-newer' 而排前面；
    // 正確行為是兩者 viewScore 皆為 0（近 26 週活躍週數也皆為 0），
    // 僅靠 createdAt desc tie-break 排序，'v-newer' 應排前面。
    expect(result.venues.map(v => v.id)).toEqual(['v-newer', 'v-high-viewcount']);
  });

  describe('viewCap 母體與整合', () => {
    const activeVenue = (id: string, extra: Record<string, unknown> = {}) =>
      venueDoc(id, {
        name: id,
        status: 'active',
        eventCount: 0,
        eventRefs: [],
        createdAt: fakeTimestamp(0),
        ...extra,
      });
    const bucket = (venueId: string, count: number) => ({
      data: () => ({ venueId, count, date: '2099-01-01' }),
    });
    // 活躍週數與新場地分數皆為 0，compositeScore = 0.3 * viewScore，可反推 viewCap
    const scoresById = async (svc: VenueService) => {
      const all = await (
        svc as unknown as { fetchAll: () => Promise<{ id: string; compositeScore: number }[]> }
      ).fetchAll();
      return new Map(all.map(v => [v.id, v.compositeScore]));
    };

    it('母體只含 active 場地：非 active 場地的高瀏覽不影響 viewCap', async () => {
      const actives = Array.from({ length: 10 }, (_, i) => activeVenue(`a${i}`));
      const pendings = Array.from({ length: 3 }, (_, i) =>
        activeVenue(`p${i}`, { status: 'pending' })
      );
      mockVenuesGet.mockResolvedValue({ docs: [...actives, ...pendings] });
      mockViewsGet.mockResolvedValue({
        docs: [...actives.map(v => bucket(v.id, 40)), ...pendings.map(v => bucket(v.id, 5000))],
      });

      const scores = await scoresById(service);
      expect(scores.get('a0')).toBeCloseTo(0.3, 10); // viewCap = 40
    });

    it('母體以 venues 清單為準：venueViewDaily 殘留 venueId 不進入 P90', async () => {
      const actives = Array.from({ length: 10 }, (_, i) => activeVenue(`a${i}`));
      mockVenuesGet.mockResolvedValue({ docs: actives });
      mockViewsGet.mockResolvedValue({
        docs: [
          ...actives.slice(0, 9).map(v => bucket(v.id, 40)),
          bucket('a9', 20),
          bucket('ghost-1', 5000),
          bucket('ghost-2', 5000),
          bucket('ghost-3', 5000),
        ],
      });

      const scores = await scoresById(service);
      // 若殘留值被計入 viewCap 會變 5000，a9 會是 0.3 * 20/5000
      expect(scores.get('a9')).toBeCloseTo((0.3 * 20) / 40, 10);
    });

    it('無 bucket 的 active 場地以 0 計入母體（viewCap 與只取有 bucket 場地不同）', async () => {
      const actives = Array.from({ length: 20 }, (_, i) => activeVenue(`a${i}`));
      mockVenuesGet.mockResolvedValue({ docs: actives });
      mockViewsGet.mockResolvedValue({ docs: [bucket('a0', 100), bucket('a1', 15)] });

      const scores = await scoresById(service);
      // 含 18 個 0：sorted idx 18 = 15 → viewCap = 30；只取 bucket 場地則 viewCap = 100
      expect(scores.get('a1')).toBeCloseTo((0.3 * 15) / 30, 10);
    });

    it('n = 11 含離群值 5000：離群場地 viewScore = 1，其餘以 P90 計算不被壓縮', async () => {
      const actives = Array.from({ length: 11 }, (_, i) => activeVenue(`a${i}`));
      mockVenuesGet.mockResolvedValue({ docs: actives });
      const views = [5000, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50];
      mockViewsGet.mockResolvedValue({ docs: actives.map((v, i) => bucket(v.id, views[i])) });

      const scores = await scoresById(service);
      expect(scores.get('a0')).toBeCloseTo(0.3, 10);
      expect(scores.get('a5')).toBeCloseTo((0.3 * 25) / 50, 10); // viewCap = 50
    });

    it('新權重生效：舊權重（0.5/0.3/0.2、cap 300）A 在前，新規則 B 在前', async () => {
      const filler = Array.from({ length: 8 }, (_, i) => activeVenue(`f${i}`));
      const venueA = activeVenue('A', { createdAt: fakeTimestamp(Date.now()) }); // 新場地、0 瀏覽
      const venueB = activeVenue('B'); // 舊場地、100 瀏覽
      mockVenuesGet.mockResolvedValue({ docs: [venueA, venueB, ...filler] });
      mockViewsGet.mockResolvedValue({
        docs: [bucket('B', 100), ...filler.map(v => bucket(v.id, 100))],
      });

      // 舊：A = 0.2、B = 0.3 * 100/300 = 0.1；新（viewCap = 100）：A = 0.25、B = 0.3
      const result = await service.getVenues({});
      if (Array.isArray(result)) throw new Error('expected paginated result');
      const ids = result.venues.map(v => v.id);
      expect(ids.indexOf('B')).toBeLessThan(ids.indexOf('A'));
    });

    it('viewCap 求出不新增 Firestore 讀取：venues get、db.getAll、venueViewDaily query 各 1 次', async () => {
      const firebase = jest.requireMock('../../src/config/firebase');
      const actives = Array.from({ length: 11 }, (_, i) =>
        activeVenue(`a${i}`, { eventRefs: [{ id: `e${i}` }] })
      );
      mockVenuesGet.mockResolvedValue({ docs: actives });

      await service.getVenues({});

      expect(mockVenuesGet).toHaveBeenCalledTimes(1);
      expect(firebase.db.getAll).toHaveBeenCalledTimes(1);
      expect(mockViewsGet).toHaveBeenCalledTimes(1);
    });

    it('cache 有效期間內新增瀏覽資料，viewCap 不變；cache 失效後才重算', async () => {
      const actives = Array.from({ length: 10 }, (_, i) => activeVenue(`a${i}`));
      mockVenuesGet.mockResolvedValue({ docs: actives });
      mockViewsGet.mockResolvedValue({ docs: actives.map(v => bucket(v.id, 40)) });

      const first = await scoresById(service);
      expect(first.get('a0')).toBeCloseTo(0.3, 10); // viewCap = 40

      mockViewsGet.mockResolvedValue({ docs: actives.map(v => bucket(v.id, 400)) });
      const cached = await scoresById(service);
      expect(cached.get('a0')).toBeCloseTo(0.3, 10);
      expect(mockViewsGet).toHaveBeenCalledTimes(1);

      cache.clear();
      mockViewsGet.mockResolvedValue({
        docs: [...actives.slice(1).map(v => bucket(v.id, 400)), bucket('a0', 40)],
      });
      const refreshed = await scoresById(service);
      expect(refreshed.get('a0')).toBeCloseTo((0.3 * 40) / 400, 10); // viewCap = 400
    });

    it('API response 不含 compositeScore 與 viewCap', async () => {
      mockVenuesGet.mockResolvedValue({ docs: [activeVenue('a0')] });

      const result = await service.getVenues({});
      if (Array.isArray(result)) throw new Error('expected paginated result');
      expect(result.venues[0]).not.toHaveProperty('compositeScore');
      expect(result.venues[0]).not.toHaveProperty('viewCap');
    });
  });

  describe('mapDocToVenue：列表帶出 transitStops（VL-001、VL-002）', () => {
    const trainStops = [{ type: 'train', station: '基隆', walkMinutes: 5 }];
    const docs = () => [
      venueDoc('va', {
        name: 'a',
        status: 'active',
        eventCount: 3,
        eventRefs: [],
        nearestMrt: '忠孝復興',
        mrtWalkMinutes: 3,
      }),
      venueDoc('vb', {
        name: 'b',
        status: 'active',
        eventCount: 2,
        eventRefs: [],
        nearestMrt: '忠孝復興',
        mrtWalkMinutes: 3,
        transitStops: [],
      }),
      venueDoc('vc', {
        name: 'c',
        status: 'active',
        eventCount: 1,
        eventRefs: [],
        nearestMrt: '忠孝復興',
        mrtWalkMinutes: 3,
        transitStops: trainStops,
      }),
    ];

    it('VL-001：沒有 key → null；[] → []；有資料原樣；nearestMrt、mrtWalkMinutes 照舊', async () => {
      mockVenuesGet.mockResolvedValue({ docs: docs() });

      const list = await service.getVenues({ status: 'active' });
      const result = Array.isArray(list) ? list : list.venues;
      const byId = new Map(result.map(v => [v.id, v]));

      expect(byId.get('va')?.transitStops).toBeNull();
      expect(byId.get('vb')?.transitStops).toEqual([]);
      expect(byId.get('vc')?.transitStops).toEqual(trainStops);
      for (const v of result) {
        expect(v.nearestMrt).toBe('忠孝復興');
        expect(v.mrtWalkMinutes).toBe(3);
      }
    });

    it('VL-002：sort=random 也帶出 transitStops（走 fetchAll → mapDocToVenue，不 mock getWithLock）', async () => {
      mockVenuesGet.mockResolvedValue({ docs: docs() });

      const result = (await service.getVenues({ sort: 'random', limit: 10 })) as Venue[];
      const byId = new Map(result.map(v => [v.id, v]));

      expect(byId.get('va')?.transitStops).toBeNull();
      expect(byId.get('vb')?.transitStops).toEqual([]);
      expect(byId.get('vc')?.transitStops).toEqual(trainStops);
    });
  });

  it('mapDocToVenue：lat 缺值但 lng 有值時，兩者正規化為 (0,0)，判定為缺座標並排在最後（防止單側缺值誤判為有效座標）', async () => {
    const venues = [
      venueDoc('v-half-missing', {
        name: '只有經度的場地',
        status: 'active',
        eventCount: 0,
        eventRefs: [],
        lat: null,
        lng: 121.5,
      }),
      venueDoc('v-valid', {
        name: '座標正常的場地',
        status: 'active',
        eventCount: 0,
        eventRefs: [],
        lat: 25.1,
        lng: 121.5,
      }),
    ];
    mockVenuesGet.mockResolvedValue({ docs: venues });

    // 使用者座標故意貼近 (0, 121.5)：若 mapDocToVenue 把單側缺值的場地變成
    // { lat: 0, lng: 121.5 }（只把缺的那一邊設 0、另一邊維持原值），會被誤判為有效
    // 座標且距離使用者極近，排到第一位。正確行為是兩邊都正規化為 (0, 0)，
    // isMissingVenueCoords(0, 0) === true，一律排在最後。
    const result = await service.getVenues({
      sort: 'distance',
      userCoords: { lat: 0, lng: 121.5 },
    });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['v-valid', 'v-half-missing']);
    expect(result.venues.find(v => v.id === 'v-half-missing')).toMatchObject({ lat: 0, lng: 0 });
  });
});

// --- 場地距離最近排序（sort=distance）--------------------------------------
// 對應 specs/features/venue-distance-sort/qa.md 後端情境 1-7

describe('VenueService.getVenues — sort=distance', () => {
  let getWithLockSpy: jest.SpyInstance;

  // 使用者座標：台北 101 附近
  const userCoords = { lat: 25.033, lng: 121.5654 };

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({});
  });

  afterEach(() => {
    getWithLockSpy.mockRestore();
  });

  it('情境 1：有座標場地依距離由近到遠排序', async () => {
    const venues = [
      // 刻意打亂原始順序，確認排序而非沿用輸入順序
      buildScoredVenue({ id: 'far', lat: 22.6273, lng: 120.3014 }), // 高雄，最遠
      buildScoredVenue({ id: 'near', lat: 25.033, lng: 121.566 }), // 幾乎同點，最近
      buildScoredVenue({ id: 'mid', lat: 25.0478, lng: 121.517 }), // 台北車站，中距離
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({ sort: 'distance', userCoords });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['near', 'mid', 'far']);
  });

  it('情境 2：缺座標場地（undefined/null/NaN/兩者為 0）一律排在有座標場地之後', async () => {
    const venues = [
      buildScoredVenue({ id: 'missing-undefined', lat: undefined, lng: undefined }),
      buildScoredVenue({ id: 'has-coords', lat: 25.033, lng: 121.566 }),
      buildScoredVenue({ id: 'missing-null', lat: null, lng: null }),
      buildScoredVenue({ id: 'missing-zero', lat: 0, lng: 0 }),
      buildScoredVenue({ id: 'missing-nan', lat: NaN, lng: NaN }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({ sort: 'distance', userCoords });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    const ids = result.venues.map(v => v.id);
    expect(ids[0]).toBe('has-coords');
    expect(ids.slice(1).sort()).toEqual(
      ['missing-undefined', 'missing-null', 'missing-zero', 'missing-nan'].sort()
    );
  });

  it('情境 3：只有一邊為 0（lat=0, lng=121.5）視為有效座標，正常參與排序，不被排到最後', async () => {
    const venues = [
      buildScoredVenue({ id: 'zero-lat-only', lat: 0, lng: 121.5 }),
      buildScoredVenue({ id: 'missing', lat: undefined, lng: undefined }),
      buildScoredVenue({ id: 'far', lat: 22.6273, lng: 120.3014 }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({ sort: 'distance', userCoords });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    const ids = result.venues.map(v => v.id);
    // 'zero-lat-only' 有效座標，距離比 'far' 遠（不同緯度差很大）但仍排在真正缺座標的 'missing' 之前
    expect(ids.indexOf('zero-lat-only')).toBeLessThan(ids.indexOf('missing'));
    expect(ids[ids.length - 1]).toBe('missing');
  });

  it('情境 4a：距離相同時依 compositeScore desc → createdAt desc → id asc tie-break', async () => {
    const samePoint = { lat: 25.05, lng: 121.6 };
    const venues = [
      buildScoredVenue({
        id: 'low-score',
        ...samePoint,
        compositeScore: 0.2,
        createdAt: { toMillis: () => 2000 },
      }),
      buildScoredVenue({
        id: 'high-score',
        ...samePoint,
        compositeScore: 0.9,
        createdAt: { toMillis: () => 1000 },
      }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({ sort: 'distance', userCoords });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['high-score', 'low-score']);
  });

  it('情境 4b：缺座標場地彼此之間同樣依 compositeScore tie-break，而非隨機或原始順序', async () => {
    const venues = [
      buildScoredVenue({ id: 'missing-low', lat: undefined, lng: undefined, compositeScore: 0.1 }),
      buildScoredVenue({ id: 'missing-high', lat: undefined, lng: undefined, compositeScore: 0.9 }),
      buildScoredVenue({ id: 'has-coords', lat: 25.033, lng: 121.566, compositeScore: 0 }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({ sort: 'distance', userCoords });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(result.venues.map(v => v.id)).toEqual(['has-coords', 'missing-high', 'missing-low']);
  });

  it('情境 5：距離相同＋缺座標混合，跨頁（limit=1, page:1/2/3）無重複、無遺漏', async () => {
    const samePoint = { lat: 25.05, lng: 121.6 };
    const venues = [
      buildScoredVenue({
        id: 'b',
        ...samePoint,
        compositeScore: 0.5,
        createdAt: { toMillis: () => 1000 },
      }),
      buildScoredVenue({
        id: 'a',
        ...samePoint,
        compositeScore: 0.5,
        createdAt: { toMillis: () => 1000 },
      }),
      buildScoredVenue({ id: 'missing', lat: undefined, lng: undefined, compositeScore: 0.5 }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const service = new VenueService();
    const page1 = await service.getVenues({ sort: 'distance', userCoords, limit: 1, page: 1 });
    const page2 = await service.getVenues({ sort: 'distance', userCoords, limit: 1, page: 2 });
    const page3 = await service.getVenues({ sort: 'distance', userCoords, limit: 1, page: 3 });
    if (Array.isArray(page1) || Array.isArray(page2) || Array.isArray(page3)) {
      throw new Error('expected paginated result');
    }

    const ids = [...page1.venues, ...page2.venues, ...page3.venues].map(v => v.id);
    expect(ids).toEqual(['a', 'b', 'missing']); // 有座標依 id asc tie-break 排前面，缺座標排最後
  });

  it('情境 6：與 region/capacityRange/search 同時疊加，先完成三者 filter 交集再依距離排序', async () => {
    const venues = [
      // 符合 region=台北 + capacityRange=20-40 + search='abc' 的兩筆，距離不同
      buildScoredVenue({
        id: 'match-near',
        region: '台北',
        capacityRange: '20-40',
        name: 'ABC Mart',
        lat: 25.033,
        lng: 121.566,
      }),
      buildScoredVenue({
        id: 'match-far',
        region: '台北',
        capacityRange: '20-40',
        name: 'ABC Mart 分店',
        lat: 22.6273,
        lng: 120.3014,
      }),
      // 地區不符（新北），即使座標比 match-far 更近也應被排除
      buildScoredVenue({
        id: 'wrong-region',
        region: '新北',
        capacityRange: '20-40',
        name: 'ABC Mart 新北店',
        lat: 25.034,
        lng: 121.567,
      }),
      // capacityRange 不符（60以上），座標比 match-near 更近也應被排除
      buildScoredVenue({
        id: 'wrong-capacity',
        region: '台北',
        capacityRange: '60以上',
        name: 'ABC Mart 大場地',
        lat: 25.033,
        lng: 121.566,
      }),
      // 名稱不含 'abc'，座標比 match-near 更近也應被排除
      buildScoredVenue({
        id: 'wrong-name',
        region: '台北',
        capacityRange: '20-40',
        name: '完全不相關的名稱',
        lat: 25.033,
        lng: 121.566,
      }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({
      sort: 'distance',
      userCoords,
      region: ['台北'],
      capacityRange: '20-40',
      search: 'abc',
    });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    // 只有 region + capacityRange + search 三者都符合的兩筆進入結果，依距離排序
    expect(result.venues.map(v => v.id)).toEqual(['match-near', 'match-far']);
  });

  it('情境 7：回傳的 venue 物件不含任何新欄位（如 distanceMeters、compositeScore）', async () => {
    const venues = [buildScoredVenue({ id: 'v1', lat: 25.033, lng: 121.566, compositeScore: 0.7 })];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const result = await new VenueService().getVenues({ sort: 'distance', userCoords });
    if (Array.isArray(result)) throw new Error('expected paginated result');
    expect(Object.keys(result.venues[0]).sort()).toEqual(Object.keys(makeBaseVenue()).sort());
    expect(result.venues[0]).not.toHaveProperty('distanceMeters');
    expect(result.venues[0]).not.toHaveProperty('compositeScore');
  });

  it('sort 非 distance 時即使傳了 userCoords 也不受影響，回傳形狀與現況一致', async () => {
    const venues = [
      buildScoredVenue({ id: 'v1', compositeScore: 0.2 }),
      buildScoredVenue({ id: 'v2', compositeScore: 0.9 }),
    ];
    getWithLockSpy = jest.spyOn(cache, 'getWithLock').mockResolvedValue(venues);

    const withCoords = await new VenueService().getVenues({ sort: 'composite', userCoords });
    const withoutCoords = await new VenueService().getVenues({ sort: 'composite' });
    if (Array.isArray(withCoords) || Array.isArray(withoutCoords)) {
      throw new Error('expected paginated result');
    }
    expect(withCoords.venues.map(v => v.id)).toEqual(withoutCoords.venues.map(v => v.id));
    expect(withCoords.venues.map(v => v.id)).toEqual(['v2', 'v1']);
  });
});

describe('VenueService — venue-tags 欄位', () => {
  const ts = (iso: string) => ({
    toMillis: () => new Date(iso).getTime(),
    toDate: () => new Date(iso),
  });
  const eventRef = (id: string) => ({ id });

  // 場地 A：有新欄位與私密欄位；場地 B：舊文件，沒有任何新欄位
  const venueA = {
    name: 'A',
    region: '台北',
    status: 'active',
    eventCount: 1,
    createdAt: ts('2026-01-01T00:00:00Z'),
    tags: [
      { slug: 'goods_distribution' },
      { slug: 'free_venue', limited: true, until: '2026-10-15' },
    ],
    sourceLinks: ['https://a.com/doc'],
    equipmentNote: '投影機',
    infoUpdatedOn: '2026-10-01',
    calendarUrl: 'https://calendar.example.com/a',
    bookingFormUrl: 'https://forms.gle/a',
    submission: { submittedAt: ts('2026-10-01T00:00:00Z'), confirmedAt: null },
    eventRefs: [eventRef('ev-1')],
  };
  const venueB = { name: 'B', region: '台北', status: 'active', eventCount: 0, eventRefs: [] };
  const docsById: Record<string, Record<string, unknown>> = { a: venueA, b: venueB };

  // 活動台北 10/16 00:00 開始、10/20 23:59:59 結束
  const eventDoc = {
    id: 'ev-1',
    exists: true,
    data: () => ({
      status: 'approved',
      title: '生咖',
      artists: [{ name: 'X' }],
      datetime: { start: ts('2026-10-15T16:00:00.000Z'), end: ts('2026-10-20T15:59:59.000Z') },
    }),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockImplementation((name: string) => {
      if (name === 'venueViewDaily') {
        return { where: () => ({ get: () => Promise.resolve({ docs: [] }) }) };
      }
      return {
        orderBy: () => ({
          get: () =>
            Promise.resolve({
              docs: Object.entries(docsById).map(([id, data]) => ({ id, data: () => data })),
            }),
        }),
        doc: (id: string) => ({
          id,
          get: () =>
            Promise.resolve(
              docsById[id]
                ? { id, exists: true, data: () => docsById[id] }
                : { id, exists: false, data: () => undefined }
            ),
          update: mockUpdate,
          set: mockSet,
        }),
      };
    });
    (firebase.db.getAll as jest.Mock).mockResolvedValue([eventDoc]);
    mockUpdate.mockResolvedValue(undefined);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(new Date('2026-10-15T04:00:00Z')); // 台北 10/15 12:00
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const listVenues = async (params = {}) => {
    const result = await new VenueService().getVenues(params);
    return (Array.isArray(result) ? result : result.venues) as unknown as Record<string, unknown>[];
  };

  it('詳情：連結的活動 datetime 壞掉時跳過該筆，其餘活動照常回傳（不噴 500）', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    const corruptedDoc = {
      id: 'ev-bad',
      exists: true,
      data: () => ({
        status: 'approved',
        title: '壞掉的活動',
        artists: [],
        datetime: { start: ts('2026-10-15T16:00:00.000Z'), end: { _seconds: 1, _nanoseconds: 0 } },
      }),
    };
    (firebase.db.getAll as jest.Mock).mockResolvedValue([eventDoc, corruptedDoc]);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const detail = await new VenueService().getVenueById('a');

    expect(detail!.events.map(e => e.id)).toEqual(['ev-1']);
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('ev-bad'));
    consoleErrorSpy.mockRestore();
  });

  it('詳情：活動文件內容帶了不同的 id 欄位時，活動卡片仍回傳 Firestore 文件 ID', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.getAll as jest.Mock).mockResolvedValue([
      { ...eventDoc, data: () => ({ ...eventDoc.data(), id: 'stale-id' }) },
    ]);

    const detail = await new VenueService().getVenueById('a');

    expect(detail!.events.map(e => e.id)).toEqual(['ev-1']);
  });

  it('TC-001 列表每筆都有 tags（舊文件為 []），不含詳情專屬欄位；詳情帶四欄與預設值', async () => {
    const list = await listVenues({ sort: 'name' });
    const a = list.find(v => v.id === 'a')!;
    const b = list.find(v => v.id === 'b')!;
    expect(a.tags).toEqual(venueA.tags);
    expect(b.tags).toEqual([]);
    for (const v of [a, b]) {
      expect(v).not.toHaveProperty('sourceLinks');
      expect(v).not.toHaveProperty('equipmentNote');
      expect(v).not.toHaveProperty('infoUpdatedOn');
      expect(v).not.toHaveProperty('bookingFormUrl');
    }

    const service = new VenueService();
    const detailA = await service.getVenueById('a');
    expect(detailA).toMatchObject({
      tags: venueA.tags,
      sourceLinks: ['https://a.com/doc'],
      equipmentNote: '投影機',
      infoUpdatedOn: '2026-10-01',
      bookingFormUrl: 'https://forms.gle/a',
    });
    const detailB = await service.getVenueById('b');
    expect(detailB).toMatchObject({
      tags: [],
      sourceLinks: [],
      equipmentNote: '',
      infoUpdatedOn: null,
    });
    // 舊文件也要有 key（null），不能是 undefined
    expect(detailB).toHaveProperty('bookingFormUrl', null);

    expect(await service.getAdminVenueById('a')).toHaveProperty(
      'bookingFormUrl',
      'https://forms.gle/a'
    );
    expect(await service.getAdminVenueById('b')).toHaveProperty('bookingFormUrl', null);
  });

  it('TC-083 公開 API 不洩漏 calendarUrl、submission；只有 admin 詳情有', async () => {
    const service = new VenueService();
    const lists = [await listVenues({}), await listVenues({ status: 'all' })];
    for (const v of lists.flat()) {
      expect(v).not.toHaveProperty('calendarUrl');
      expect(v).not.toHaveProperty('submission');
    }
    const detail = await service.getVenueById('a');
    expect(detail).not.toHaveProperty('calendarUrl');
    expect(detail).not.toHaveProperty('submission');

    const admin = await service.getAdminVenueById('a');
    expect(admin).toHaveProperty('calendarUrl', 'https://calendar.example.com/a');
  });

  it('TC-028 讀出快取後才過濾：跨過台北午夜後不清快取，過期標籤消失，快取物件保留原始 tags', async () => {
    const service = new VenueService();
    jest.setSystemTime(new Date('2026-10-15T15:00:00Z'));
    expect((await service.getVenueById('a'))!.tags).toHaveLength(2);
    expect((await listVenues({}))[0].tags).toHaveLength(2);

    jest.setSystemTime(new Date('2026-10-15T16:01:00Z')); // 台北 10/16 00:01
    expect((await service.getVenueById('a'))!.tags).toEqual([{ slug: 'goods_distribution' }]);
    expect((await listVenues({})).find(v => v.id === 'a')!.tags).toEqual([
      { slug: 'goods_distribution' },
    ]);

    expect(cache.get<{ tags: unknown[] }>('venue:detail:a')!.tags).toHaveLength(2);
    const all = cache.get<{ id: string; tags: unknown[] }[]>('venues:all')!;
    expect(all.find(v => v.id === 'a')!.tags).toHaveLength(2);
  });

  it.each([
    ['無 sort（分頁）', {}],
    ['sort=random&limit=8', { sort: 'random', limit: 8 }],
    ['sort=distance', { sort: 'distance', userCoords: { lat: 25, lng: 121 } }],
  ])('TC-029 列表回傳路徑都過濾過期標籤：%s', async (_name, params) => {
    jest.setSystemTime(new Date('2026-10-16T04:00:00Z'));
    const a = (await listVenues(params)).find(v => v.id === 'a')!;
    expect(a.tags).toEqual([{ slug: 'goods_distribution' }]);
  });

  it('TC-031 timeStatus 在讀出快取後才算（公開與 admin 詳情），快取不寫入 timeStatus', async () => {
    const service = new VenueService();
    jest.setSystemTime(new Date('2026-10-15T15:59:00Z')); // 台北 10/15 23:59
    expect((await service.getVenueById('a'))!.events[0].timeStatus).toBe('upcoming');
    expect((await service.getAdminVenueById('a'))!.events[0].timeStatus).toBe('upcoming');

    jest.setSystemTime(new Date('2026-10-15T16:00:00Z')); // 台北 10/16 00:00
    expect((await service.getVenueById('a'))!.events[0].timeStatus).toBe('ongoing');
    expect((await service.getAdminVenueById('a'))!.events[0].timeStatus).toBe('ongoing');

    for (const key of ['venue:detail:a', 'venue:admin:detail:a']) {
      expect(cache.get<{ events: object[] }>(key)!.events[0]).not.toHaveProperty('timeStatus');
    }
  });

  describe('TC-003 admin PATCH 寫入、清空新欄位', () => {
    it('a：寫入五欄（整個覆蓋）、清四個快取 key；admin 詳情回原始 tags（含過期）與 calendarUrl', async () => {
      jest.setSystemTime(new Date('2026-10-20T04:00:00Z')); // free_venue 已過期
      const deleteSpy = jest.spyOn(cache, 'delete');
      const clearPatternSpy = jest.spyOn(cache, 'clearPattern');
      const body = {
        tags: [{ slug: 'private_booking' }],
        sourceLinks: ['https://b.com'],
        equipmentNote: '音響',
        infoUpdatedOn: '2026-10-20',
        calendarUrl: 'https://calendar.example.com/new',
        bookingFormUrl: 'https://forms.gle/new',
      };

      await new VenueService().updateVenue('a', body);

      expect(mockUpdate.mock.calls[0][0]).toMatchObject(body);
      expect(deleteSpy).toHaveBeenCalledWith('venues:all');
      expect(deleteSpy).toHaveBeenCalledWith('venue:detail:a');
      expect(deleteSpy).toHaveBeenCalledWith('venue:admin:detail:a');
      expect(clearPatternSpy).toHaveBeenCalledWith('admin:venues:');
      deleteSpy.mockRestore();
      clearPatternSpy.mockRestore();

      const admin = await new VenueService().getAdminVenueById('a');
      expect(admin!.tags).toEqual(venueA.tags);
      expect(admin!.calendarUrl).toBe('https://calendar.example.com/a');
    });

    it('b：空值也照寫（不當成沒帶）', async () => {
      await new VenueService().updateVenue('a', {
        tags: [],
        sourceLinks: [],
        equipmentNote: '',
        infoUpdatedOn: null,
        calendarUrl: null,
        bookingFormUrl: null,
      });

      expect(mockUpdate.mock.calls[0][0]).toMatchObject({
        tags: [],
        sourceLinks: [],
        equipmentNote: '',
        infoUpdatedOn: null,
        calendarUrl: null,
        bookingFormUrl: null,
      });
    });
  });

  it('TC-058（後端）body 沒帶的標籤區欄位，update() 也不含', async () => {
    await new VenueService().updateVenue('a', { name: '新店名' });

    const written = mockUpdate.mock.calls[0][0];
    expect(written.name).toBe('新店名');
    for (const key of [
      'tags',
      'sourceLinks',
      'equipmentNote',
      'infoUpdatedOn',
      'calendarUrl',
      'bookingFormUrl',
    ]) {
      expect(written).not.toHaveProperty(key);
    }
  });

  it('admin 列表（getAdminVenues）不帶 submission，回應與快取都沒有（詳情回 submission 見 TC-001／TC-003 第 2 階段）', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({
      get: () => Promise.resolve({ docs: [{ id: 'a', data: () => venueA }] }),
    });
    const result = await new AdminService().getAdminVenues({});
    expect(result.data[0]).not.toHaveProperty('submission');
    expect(result.data[0].tags).toEqual(venueA.tags);
    expect(cache.get<object[]>('admin:venues:all')![0]).not.toHaveProperty('submission');
    expect(venueA).toHaveProperty('submission'); // source doc data not mutated
  });

  it('TC-029 admin 列表（adminService.getAdminVenues）保留原始 tags', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({
      get: () => Promise.resolve({ docs: [{ id: 'a', data: () => venueA }] }),
      where: () => ({ get: () => Promise.resolve({ docs: [{ id: 'a', data: () => venueA }] }) }),
    });
    jest.setSystemTime(new Date('2026-10-20T04:00:00Z'));
    const result = await new AdminService().getAdminVenues({});
    expect(result.data[0].tags).toEqual(venueA.tags);
  });

  it('admin 列表：舊文件沒有 tags 欄位時回 []', async () => {
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockReturnValue({
      get: () => Promise.resolve({ docs: [{ id: 'b', data: () => venueB }] }),
    });
    const result = await new AdminService().getAdminVenues({});
    expect(result.data[0].tags).toEqual([]);
  });
});

describe('VenueService — 店家建議 submission（第 2 階段）', () => {
  const ts = (iso: string) => ({
    toMillis: () => new Date(iso).getTime(),
    toDate: () => new Date(iso),
  });
  const docsById: Record<string, Record<string, unknown> | undefined> = {};

  const submissionBase = {
    name: '測試場地',
    address: '台北市測試路 1 號',
    region: '台北',
    capacityRange: '20-40' as CapacityRange,
    preferredContact: 'instagram' as const,
    coverPhoto: 'https://example.com/cover.jpg',
    socialMedia: { instagram: 'venue' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of Object.keys(docsById)) delete docsById[key];
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockImplementation(() => ({
      doc: (id?: string) => ({
        id: id ?? 'new-venue',
        get: () =>
          Promise.resolve(
            id && docsById[id]
              ? { id, exists: true, data: () => docsById[id] }
              : { id, exists: false, data: () => undefined }
          ),
        update: mockUpdate,
        set: mockSet,
      }),
    }));
    mockUpdate.mockResolvedValue(undefined);
    mockSet.mockResolvedValue(undefined);
  });

  describe('createVenueSubmission 帶 venueConditions', () => {
    const venueConditions = {
      uses: { options: ['goods_distribution' as const, 'can_decorate' as const] },
      fees: { venueFee: 'free' as const },
      services: { options: ['early_setup' as const] },
      spaceTypes: { options: ['cafe' as const] },
      note: '可租扭蛋機',
      sourceLinks: ['https://a.com/doc'],
      calendarUrl: 'https://calendar.example.com/a',
    };

    it('寫入 submission（answers、suggestedTags、confirmedAt: null）；calendarUrl 寫進正式欄位；標籤區其他欄位留空', async () => {
      const result = await new VenueService().createVenueSubmission({
        ...submissionBase,
        venueConditions,
      });

      const written = mockSet.mock.calls[0][0];
      expect(written).toMatchObject({
        tags: [],
        sourceLinks: [],
        equipmentNote: '',
        infoUpdatedOn: null,
        calendarUrl: 'https://calendar.example.com/a',
        status: 'pending',
      });
      // calendarUrl lives only in the formal field (review #8)
      const { calendarUrl: _calendarUrl, ...answersWithoutCalendar } = venueConditions;
      void _calendarUrl;
      expect(written.submission.answers).toEqual(answersWithoutCalendar);
      expect(written.submission.answers).not.toHaveProperty('calendarUrl');
      expect(written.submission.confirmedAt).toBeNull();
      expect(written.submission.submittedAt).toBeDefined();
      expect(written.submission.suggestedTags).toEqual([
        { slug: 'goods_distribution', source: 'store' },
        { slug: 'can_decorate', source: 'store' },
        { slug: 'free_venue', source: 'store' },
        { slug: 'early_setup', source: 'store' },
        { slug: 'cafe', source: 'store' },
      ]);
      // 回應不帶 submission、calendarUrl
      expect(result).not.toHaveProperty('submission');
      expect(result).not.toHaveProperty('calendarUrl');
    });

    it('venueConditions 沒有 calendarUrl 時存 null', async () => {
      await new VenueService().createVenueSubmission({
        ...submissionBase,
        venueConditions: { ...venueConditions, calendarUrl: undefined },
      });
      expect(mockSet.mock.calls[0][0].calendarUrl).toBeNull();
    });

    it('沒帶 venueConditions：沒有 submission，calendarUrl 為 null（舊表單）', async () => {
      await new VenueService().createVenueSubmission(submissionBase);
      const written = mockSet.mock.calls[0][0];
      expect(written).not.toHaveProperty('submission');
      expect(written.calendarUrl).toBeNull();
    });
  });

  describe('TC-073 confirmSuggestions 讀的是最新文件', () => {
    const confirmedAt = ts('2026-10-18T00:00:00Z');
    const venue = (submission?: Record<string, unknown>) => ({
      name: 'A',
      status: 'active',
      eventRefs: [],
      ...(submission ? { submission } : {}),
    });

    it('沒有 submission → 忽略、不報錯，update() 不含 submission.confirmedAt', async () => {
      docsById.a = venue();
      await expect(
        new VenueService().updateVenue('a', { confirmSuggestions: true, name: 'B' })
      ).resolves.toBe(true);
      expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty(['submission.confirmedAt']);
      expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty('confirmSuggestions');
    });

    it('快取裡 confirmedAt 是 null、Firestore 最新文件已確認 → 忽略，既有確認時間不被覆寫', async () => {
      const service = new VenueService();
      docsById.a = venue({ submittedAt: ts('2026-10-14T17:00:00Z'), confirmedAt: null });
      const cached = await service.getAdminVenueById('a'); // 寫入 venue:admin:detail:a
      expect(cached!.submission!.confirmedAt).toBeNull();
      expect(cache.get('venue:admin:detail:a')).not.toBeNull();

      docsById.a = venue({ submittedAt: ts('2026-10-14T17:00:00Z'), confirmedAt });
      await service.updateVenue('a', { confirmSuggestions: true });

      const written = mockUpdate.mock.calls[0][0];
      expect(written).not.toHaveProperty(['submission.confirmedAt']);
      expect(written).not.toHaveProperty('submission');
    });

    it('快取和 Firestore 都是 null → 同一次 update() 寫入 submission.confirmedAt', async () => {
      docsById.a = venue({ submittedAt: ts('2026-10-14T17:00:00Z'), confirmedAt: null });
      await new VenueService().updateVenue('a', {
        confirmSuggestions: true,
        tags: [{ slug: 'deposit' }],
      });

      expect(mockUpdate).toHaveBeenCalledTimes(1);
      const written = mockUpdate.mock.calls[0][0];
      expect(written).toHaveProperty(['submission.confirmedAt']);
      expect(written['submission.confirmedAt']).not.toBeNull();
      expect(written.tags).toEqual([{ slug: 'deposit' }]);
    });

    it.each([false, undefined])(
      'confirmSuggestions 是 %p → 不寫 confirmedAt（「先不確認，只存其他欄位」）',
      async confirmSuggestions => {
        docsById.a = venue({ submittedAt: ts('2026-10-14T17:00:00Z'), confirmedAt: null });
        await new VenueService().updateVenue('a', { confirmSuggestions, description: 'x' });
        expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty(['submission.confirmedAt']);
      }
    );
  });

  it('TC-001／TC-003（第 2 階段）admin 詳情回 submission 原始資料；沒有 submission 的文件不回這個 key；公開詳情都沒有', async () => {
    const submission = {
      submittedAt: ts('2026-10-14T17:00:00Z'),
      answers: { uses: { options: ['goods_distribution'] }, note: '可租扭蛋機' },
      suggestedTags: [{ slug: 'goods_distribution', source: 'store' }],
      confirmedAt: null,
    };
    docsById.a = { name: 'A', status: 'active', eventRefs: [], submission };
    docsById.b = { name: 'B', status: 'active', eventRefs: [] };
    const service = new VenueService();

    expect((await service.getAdminVenueById('a'))!.submission).toEqual(submission);
    expect(await service.getAdminVenueById('b')).not.toHaveProperty('submission');
    expect(await service.getVenueById('a')).not.toHaveProperty('submission');
  });
});

describe('VenueService — 交通 transitStops（第 2 階段，design-backend §10）', () => {
  const docsById: Record<string, Record<string, unknown>> = {};
  const venueInput = {
    name: '測試場地',
    address: '台中市測試路 1 號',
    region: '台中',
    capacityRange: '20-40' as CapacityRange,
    preferredContact: 'instagram' as const,
    coverPhoto: 'https://example.com/cover.jpg',
    socialMedia: { instagram: 'venue' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of Object.keys(docsById)) delete docsById[key];
    const firebase = jest.requireMock('../../src/config/firebase');
    (firebase.db.collection as jest.Mock).mockImplementation((name: string) => {
      if (name === 'venueViewDaily') {
        return { where: () => ({ get: () => Promise.resolve({ docs: [] }) }) };
      }
      return {
        orderBy: () => ({
          get: () =>
            Promise.resolve({
              docs: Object.entries(docsById).map(([id, data]) => ({ id, data: () => data })),
            }),
        }),
        doc: (id?: string) => ({
          id: id ?? 'new-venue',
          get: () =>
            Promise.resolve(
              id && docsById[id]
                ? { id, exists: true, data: () => docsById[id] }
                : { id, exists: false, data: () => undefined }
            ),
          update: mockUpdate,
          set: mockSet,
        }),
      };
    });
    (firebase.db.getAll as jest.Mock).mockResolvedValue([]);
    mockUpdate.mockResolvedValue(undefined);
    mockSet.mockResolvedValue(undefined);
  });

  it('TC-135 createVenue 帶 transitStops：同一次寫入回寫 nearestMrt（站名已有類型字不再加）、mrtWalkMinutes；body 的 nearestMrt 被忽略', async () => {
    const transitStops = [{ type: 'train' as const, station: '台中火車站', walkMinutes: 8 }];
    const result = await new VenueService().createVenue({
      ...venueInput,
      nearestMrt: '中山',
      mrtWalkMinutes: 1,
      transitStops,
    });

    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(mockSet.mock.calls[0][0]).toMatchObject({
      transitStops,
      nearestMrt: '台中火車站',
      mrtWalkMinutes: 8,
    });
    expect(result).toMatchObject({ transitStops, nearestMrt: '台中火車站', mrtWalkMinutes: 8 });
  });

  it('createVenue 沒帶 transitStops：不寫這個 key，nearestMrt 照舊（舊表單）', async () => {
    const result = await new VenueService().createVenue({
      ...venueInput,
      nearestMrt: '中山',
      mrtWalkMinutes: 3,
    });
    const written = mockSet.mock.calls[0][0];
    expect(written).not.toHaveProperty('transitStops');
    expect(written).toMatchObject({ nearestMrt: '中山', mrtWalkMinutes: 3 });
    expect(result.transitStops).toBeNull();
  });

  describe('TC-136 updateVenue 的交通覆蓋、清空與回寫', () => {
    beforeEach(() => {
      docsById.a = {
        name: 'A',
        status: 'active',
        nearestMrt: '舊站',
        mrtWalkMinutes: 9,
        transitStops: [{ type: 'mrt', station: '舊站', walkMinutes: 9 }],
      };
    });

    it('a：整個覆蓋；照類型優先序、同類型取陣列最前面那筆回寫', async () => {
      const transitStops = [
        { type: 'bus' as const, station: '復興新和街口', walkMinutes: 3 },
        { type: 'mrt' as const, station: '中山', walkMinutes: 5 },
        { type: 'mrt' as const, station: '雙連', walkMinutes: 2 },
      ];
      await new VenueService().updateVenue('a', { transitStops });
      expect(mockUpdate).toHaveBeenCalledTimes(1);
      expect(mockUpdate.mock.calls[0][0]).toMatchObject({
        transitStops,
        nearestMrt: '中山',
        mrtWalkMinutes: 5,
      });
    });

    it('b：沒帶 transitStops、帶 nearestMrt → update() 不含 transitStops，nearestMrt 照現行規則寫', async () => {
      await new VenueService().updateVenue('a', { nearestMrt: '中山' });
      const written = mockUpdate.mock.calls[0][0];
      expect(written).not.toHaveProperty('transitStops');
      expect(written.nearestMrt).toBe('中山');
      expect(written).not.toHaveProperty('mrtWalkMinutes');
    });

    it.each([
      ['c：[]', []],
      ['d：null', null],
    ])('%s → transitStops: []、nearestMrt: ""、mrtWalkMinutes: null', async (_name, value) => {
      await new VenueService().updateVenue('a', {
        transitStops: value,
        nearestMrt: '不該被採用',
        mrtWalkMinutes: 4,
      });
      expect(mockUpdate.mock.calls[0][0]).toMatchObject({
        transitStops: [],
        nearestMrt: '',
        mrtWalkMinutes: null,
      });
    });

    it.each([
      [
        '輕軌、walkMinutes: null',
        [{ type: 'light_rail' as const, station: '凱旋武昌', walkMinutes: null }],
        { nearestMrt: '輕軌 凱旋武昌', mrtWalkMinutes: null },
      ],
      [
        '公車、walkMinutes: 0（不是 null）',
        [{ type: 'bus' as const, station: '市政府', walkMinutes: 0 }],
        { nearestMrt: '公車 市政府', mrtWalkMinutes: 0 },
      ],
    ])('e：%s', async (_name, transitStops, expected) => {
      await new VenueService().updateVenue('a', { transitStops });
      expect(mockUpdate.mock.calls[0][0]).toMatchObject(expected);
    });

    it('清快取的 key 跟既有的一樣', async () => {
      const deleteSpy = jest.spyOn(cache, 'delete');
      const clearPatternSpy = jest.spyOn(cache, 'clearPattern');
      await new VenueService().updateVenue('a', { transitStops: [] });
      expect(deleteSpy.mock.calls.map(c => c[0]).sort()).toEqual(
        ['venues:all', 'venue:detail:a', 'venue:admin:detail:a'].sort()
      );
      expect(clearPatternSpy.mock.calls).toEqual([['admin:venues:']]);
      deleteSpy.mockRestore();
      clearPatternSpy.mockRestore();
    });
  });

  it('TC-137 詳情讀回交通：多筆照順序、沒有 key → null、[] → []、walkMinutes 0 與 null 原樣；列表也帶 transitStops', async () => {
    const many = [
      { type: 'bus', station: '復興新和街口', walkMinutes: 0 },
      { type: 'mrt', station: '中山', walkMinutes: null },
      { type: 'train', station: '台北車站', walkMinutes: 12 },
    ];
    docsById.many = { name: 'M', status: 'active', transitStops: many };
    docsById.legacy = { name: 'L', status: 'active', nearestMrt: '中山', mrtWalkMinutes: 5 };
    docsById.cleared = { name: 'C', status: 'active', transitStops: [] };
    const service = new VenueService();

    for (const get of [
      (id: string) => service.getVenueById(id),
      (id: string) => service.getAdminVenueById(id),
    ]) {
      expect((await get('many'))!.transitStops).toEqual(many);
      const legacy = await get('legacy');
      expect(legacy).toHaveProperty('transitStops', null);
      expect(legacy).toMatchObject({ nearestMrt: '中山', mrtWalkMinutes: 5 });
      expect((await get('cleared'))!.transitStops).toEqual([]);
    }

    const list = await service.getVenues({ sort: 'name' });
    const venues = Array.isArray(list) ? list : list.venues;
    expect(venues).toHaveLength(3);
    const listed = new Map(venues.map(v => [v.id, v.transitStops]));
    expect(listed.get('many')).toEqual(many);
    expect(listed.get('legacy')).toBeNull();
    expect(listed.get('cleared')).toEqual([]);
  });
});
