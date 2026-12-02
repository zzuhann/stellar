import { Response } from 'express';
import { VenueController } from '../../src/controllers/venueController';
import { AuthenticatedRequest } from '../../src/middleware/auth';
import { VenueService } from '../../src/services/venueService';

// Mock VenueService to avoid Firestore access.
jest.mock('../../src/services/venueService');

// 注意：這裡的 validatedQuery 模擬的是 route 層 validateRequest({ query: venueSchemas.getVenues })
// 跑完之後寫入 req.validatedQuery 的「已驗證、已轉型」結果（例如 limit/page 已是 number），
// 不是 controller 自己解析的原始 req.query 字串。格式驗證本身測在 venueValidation.test.ts。
describe('VenueController.getVenues - status 守門邏輯', () => {
  let controller: VenueController;
  let mockGetVenues: jest.Mock;
  let res: Partial<Response>;

  const dummyResult: unknown[] = [];

  beforeEach(() => {
    jest.clearAllMocks();

    mockGetVenues = jest.fn().mockResolvedValue(dummyResult);
    (VenueService as jest.Mock).mockImplementation(() => ({
      getVenues: mockGetVenues,
    }));
    controller = new VenueController();

    res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    };
  });

  const buildReq = (
    validatedQuery: Record<string, unknown>,
    user?: { uid: string; email: string; role: 'user' | 'admin' }
  ): AuthenticatedRequest => {
    return {
      query: {},
      validatedQuery,
      user,
    } as unknown as AuthenticatedRequest;
  };

  const getPassedStatus = (): string | undefined => {
    const params = mockGetVenues.mock.calls[0][0];
    return params.status;
  };

  it('情境 1：未登入、沒帶 status → 不強制覆蓋，維持 undefined（service 內預設 active）', async () => {
    const req = buildReq({});

    await controller.getVenues(req, res as Response);

    expect(getPassedStatus()).toBeUndefined();
  });

  it('情境 2：未登入、status=pending → 被覆蓋成 active', async () => {
    const req = buildReq({ status: 'pending' });

    await controller.getVenues(req, res as Response);

    expect(getPassedStatus()).toBe('active');
  });

  it('情境 3：未登入、status=all → 被覆蓋成 active', async () => {
    const req = buildReq({ status: 'all' });

    await controller.getVenues(req, res as Response);

    expect(getPassedStatus()).toBe('active');
  });

  it('情境 4：未登入、status=rejected → 被覆蓋成 active', async () => {
    const req = buildReq({ status: 'rejected' });

    await controller.getVenues(req, res as Response);

    expect(getPassedStatus()).toBe('active');
  });

  it('情境 5：登入但非 admin、status=inactive → 被覆蓋成 active', async () => {
    const req = buildReq(
      { status: 'inactive' },
      { uid: 'user-1', email: 'user@test.com', role: 'user' }
    );

    await controller.getVenues(req, res as Response);

    expect(getPassedStatus()).toBe('active');
  });

  it('情境 6：登入且為 admin、status=pending → 保留 pending，不被覆蓋', async () => {
    const req = buildReq(
      { status: 'pending' },
      { uid: 'admin-1', email: 'admin@test.com', role: 'admin' }
    );

    await controller.getVenues(req, res as Response);

    expect(getPassedStatus()).toBe('pending');
  });

  it('情境 7：登入且為 admin、沒帶 status → 不強制覆蓋，維持 undefined', async () => {
    const req = buildReq({}, { uid: 'admin-1', email: 'admin@test.com', role: 'admin' });

    await controller.getVenues(req, res as Response);

    expect(getPassedStatus()).toBeUndefined();
  });

  it('接受首頁 random 10 查詢', async () => {
    const req = buildReq({ sort: 'random', limit: 10 });

    await controller.getVenues(req, res as Response);

    expect(mockGetVenues).toHaveBeenCalledWith({ sort: 'random', limit: 10 });
  });

  it('sort=random 的回應不含 pagination（維持現況行為）', async () => {
    mockGetVenues.mockResolvedValue([{ id: 'v1' }]);
    const req = buildReq({ sort: 'random', limit: 10 });

    await controller.getVenues(req, res as Response);

    expect(res.json).toHaveBeenCalledWith({ venues: [{ id: 'v1' }] });
  });
});

// TC-001：搜尋路徑一樣受 status 守門；service 被 mock，這裡只驗 controller 傳給 service 的參數
describe('VenueController.getVenues - 搜尋時的 status 守門', () => {
  let controller: VenueController;
  let mockGetVenues: jest.Mock;
  let res: Partial<Response>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetVenues = jest.fn().mockResolvedValue({ venues: [], pagination: {} });
    (VenueService as jest.Mock).mockImplementation(() => ({ getVenues: mockGetVenues }));
    controller = new VenueController();
    res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  });

  const buildReq = (validatedQuery: Record<string, unknown>): AuthenticatedRequest =>
    ({ query: {}, validatedQuery }) as unknown as AuthenticatedRequest;

  it('TC-001：未登入帶 search 不帶 status → status 維持 undefined（service 預設 active）', async () => {
    await controller.getVenues(buildReq({ search: 'lumi lab', limit: 3 }), res as Response);

    const params = mockGetVenues.mock.calls[0][0];
    expect(params.search).toBe('lumi lab');
    expect(params.status).toBeUndefined();
  });

  it.each(['all', 'pending', 'inactive', 'rejected'])(
    'TC-001：未登入帶 search + status=%s → 被覆蓋成 active',
    async status => {
      await controller.getVenues(buildReq({ search: 'lumi lab', status }), res as Response);

      expect(mockGetVenues.mock.calls[0][0].status).toBe('active');
    }
  );
});

// 注意：capacityRange/sort/status/region 的枚舉檢查與 limit 的格式/必填檢查，
// 已改由 route 層的 validateRequest({ query: venueSchemas.getVenues }) 處理，
// 對應測試在 tests/unit/venueValidation.test.ts。以下只測 controller 在
// 「輸入已經過驗證、已寫入 req.validatedQuery」前提下，仍需自行負責的映射與業務規則。
describe('VenueController.getVenues - 已驗證輸入的映射與業務規則', () => {
  let controller: VenueController;
  let mockGetVenues: jest.Mock;
  let res: Partial<Response>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetVenues = jest.fn().mockResolvedValue({
      venues: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });
    (VenueService as jest.Mock).mockImplementation(() => ({
      getVenues: mockGetVenues,
    }));
    controller = new VenueController();

    res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    };
  });

  const buildReq = (validatedQuery: Record<string, unknown>): AuthenticatedRequest => {
    return { query: {}, validatedQuery, user: undefined } as unknown as AuthenticatedRequest;
  };

  it('非 random 模式的 response 為 { venues, pagination }', async () => {
    const req = buildReq({});

    await controller.getVenues(req, res as Response);

    expect(res.json).toHaveBeenCalledWith({
      venues: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });
  });

  it('已驗證的 search 直接透傳給 service，不再重複處理', async () => {
    await controller.getVenues(buildReq({ search: 'abc mart' }), res as Response);
    expect(mockGetVenues.mock.calls[0][0].search).toBe('abc mart');
  });

  it('未帶 search 時不傳入 service', async () => {
    await controller.getVenues(buildReq({}), res as Response);
    expect(mockGetVenues.mock.calls[0][0].search).toBeUndefined();
  });

  it('page 為合法正整數時傳入 service', async () => {
    await controller.getVenues(buildReq({ page: 2 }), res as Response);
    expect(mockGetVenues.mock.calls[0][0].page).toBe(2);
  });

  it('非 random 模式可帶 limit（不再限定僅 sort=random 使用）', async () => {
    await controller.getVenues(buildReq({ limit: 5 }), res as Response);
    expect(mockGetVenues.mock.calls[0][0].limit).toBe(5);
  });

  it('sort=random 時 page 不套用（此模式不支援分頁），即使有帶也忽略', async () => {
    mockGetVenues.mockResolvedValue([]);
    await controller.getVenues(buildReq({ sort: 'random', limit: 10, page: 2 }), res as Response);
    expect(mockGetVenues.mock.calls[0][0].page).toBeUndefined();
  });

  it('單一 region 值會被包成陣列傳入 service', async () => {
    await controller.getVenues(buildReq({ region: '台北' }), res as Response);
    expect(mockGetVenues.mock.calls[0][0].region).toEqual(['台北']);
  });

  it('陣列 region 直接傳入 service', async () => {
    await controller.getVenues(buildReq({ region: ['台北', '新北'] }), res as Response);
    expect(mockGetVenues.mock.calls[0][0].region).toEqual(['台北', '新北']);
  });

  it('req.validatedQuery 未設定時（防禦性 fallback）不丟例外，視同空 query', async () => {
    const req = { query: {}, user: undefined } as unknown as AuthenticatedRequest;
    await controller.getVenues(req, res as Response);
    expect(mockGetVenues).toHaveBeenCalledWith({});
  });

  // 對應 specs/features/venue-distance-sort/qa.md 後端情境 12
  it('情境 12a：sort=distance 且 lat/lng 皆存在時，組裝 userCoords 傳給 service', async () => {
    await controller.getVenues(
      buildReq({ sort: 'distance', lat: 25.03, lng: 121.56 }),
      res as Response
    );
    const params = mockGetVenues.mock.calls[0][0];
    expect(params.sort).toBe('distance');
    expect(params.userCoords).toEqual({ lat: 25.03, lng: 121.56 });
  });

  it('情境 12b：sort 非 distance 時，即使 validatedQuery 意外帶有 lat/lng，也不組裝 userCoords（防呆）', async () => {
    await controller.getVenues(
      buildReq({ sort: 'composite', lat: 25.03, lng: 121.56 }),
      res as Response
    );
    const params = mockGetVenues.mock.calls[0][0];
    expect(params.userCoords).toBeUndefined();
  });
});
