import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { EventService } from '../services/eventService';
import {
  EventFilterParams,
  MapDataParams,
  ReservationEventsResponse,
  UpdateEventData,
} from '../models/types';
import { cache } from '../utils/cache';
import { toPublicEvent } from '../utils/eventSanitizer';
import { z } from 'zod';
import { eventSchemas } from '../middleware/validation';

type SearchEventsQuery = z.infer<typeof eventSchemas.search>;
type TrendingEventsQuery = z.infer<typeof eventSchemas.trending>;

export class EventController {
  private eventService: EventService;

  constructor() {
    this.eventService = new EventService();
  }

  // 取得活動列表（支援進階篩選和分頁）
  getActiveEvents = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const filters: EventFilterParams = {
      search: req.query.search as string,
      artistId: req.query.artistId as string,
      status: req.query.status as 'pending' | 'approved' | 'rejected',
      region: req.query.region as string,
      createdBy: req.query.createdBy as string,
      startTimeFrom: req.query.startTimeFrom as string,
      startTimeTo: req.query.startTimeTo as string,
      page: req.query.page ? parseInt(req.query.page as string) : undefined,
      limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
      sortBy: req.query.sortBy as 'title' | 'startTime' | 'createdAt' | undefined,
      sortOrder: req.query.sortOrder as 'asc' | 'desc' | undefined,
    };

    // 檢查權限：用戶只能查看自己的投稿或公開的資料
    if (filters.createdBy && req.user) {
      if (filters.createdBy !== req.user.uid && req.user.role !== 'admin') {
        throw new AppError(403, 'FORBIDDEN', 'Permission denied');
      }
    }

    // 如果沒有提供 status，預設為 'approved'（只顯示已審核通過的活動）
    if (!filters.status) {
      filters.status = 'approved';
    }

    // 安全性：非管理員一律只能查詢 approved 狀態的活動，
    // 避免未登入或一般使用者透過 status 參數拿到 pending/rejected 等未公開資料
    if (filters.status !== 'approved' && req.user?.role !== 'admin') {
      filters.status = 'approved';
    }

    // 如果有 checkFavorite=true 且用戶已登入，則傳遞 userId
    const checkFavorite = req.query.checkFavorite === 'true';
    const userId = checkFavorite && req.user ? req.user.uid : undefined;

    const result = await this.eventService.getEventsWithFilters(filters, userId);
    res.json(result);
  };

  // 取得待審核的活動（僅管理員）
  getPendingEvents = async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
    const events = await this.eventService.getPendingEvents();
    res.json(events);
  };

  // 取得單一活動詳情
  getEventById = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    // 如果用戶已登入，則傳遞 userId 以取得收藏狀態
    const userId = req.user?.uid;
    const userRole = req.user?.role;
    const event = await this.eventService.getEventById(id, userId, userRole);

    if (!event) {
      throw new AppError(404, 'EVENT_NOT_FOUND', 'Event not found');
    }

    res.json(event);
  };

  // 新增活動
  createEvent = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { submitterEmail, ...eventData } = req.body;
    const userId = req.user?.uid;
    const userEmail = req.user?.email || submitterEmail || '';

    // 驗證必填欄位
    const requiredFields = ['artistIds', 'title', 'location', 'datetime'];
    for (const field of requiredFields) {
      if (!eventData[field]) {
        throw new AppError(400, 'VALIDATION_ERROR', `${field} is required`, field);
      }
    }

    // 驗證 artistIds 是陣列且不為空
    if (!Array.isArray(eventData.artistIds) || eventData.artistIds.length === 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'artistIds must be a non-empty array',
        'artistIds'
      );
    }

    const event = await this.eventService.createEvent(eventData, userId, userEmail, req.user?.role);
    // Never echo the submitter's email or the internal source back to the client.
    // Only admins can create imports, so the import's previewKey goes back to an admin only.
    res
      .status(201)
      .json(
        event.previewKey
          ? { ...toPublicEvent(event), previewKey: event.previewKey }
          : toPublicEvent(event)
      );
  };

  // 編輯活動
  updateEvent = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const updateData: UpdateEventData = req.body;
    const userId = req.user?.uid;
    const userRole = req.user?.role;

    // 驗證時間資料格式（如果提供）
    if (updateData.datetime) {
      if (!updateData.datetime.start || !updateData.datetime.end) {
        res
          .status(400)
          .json({ error: 'Both start and end datetime are required when updating datetime' });
        return;
      }
    }

    const event = await this.eventService.updateEvent(id, updateData, userId, userRole);
    res.json(event);
  };

  // 審核活動（僅管理員）
  reviewEvent = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const { status, reason } = req.body; // 加入 reason 參數

    if (!['approved', 'rejected'].includes(status)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid status', 'status');
    }

    const event = await this.eventService.updateEventStatus(id, status, reason);
    res.json(event);
  };

  // 審核通過活動（僅管理員）
  approveEvent = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const event = await this.eventService.updateEventStatus(id, 'approved');
    res.json(event);
  };

  // 拒絕活動（僅管理員）
  rejectEvent = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const { reason } = req.body; // 從 request body 取得拒絕原因
    const event = await this.eventService.updateEventStatus(id, 'rejected', reason);
    res.json(event);
  };

  // 批次審核活動（僅管理員）
  batchReviewEvents = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { updates } = req.body;

    const events = await this.eventService.batchUpdateEventStatus(updates);

    res.json(events);
  };

  // 刪除活動（僅管理員或活動創建者）
  deleteEvent = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.user?.uid;
    const userRole = req.user?.role;

    await this.eventService.deleteEvent(id, userId, userRole);
    res.json({ message: 'Event deleted successfully' });
  };

  // 重新送審活動
  resubmitEvent = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.user?.uid;

    const event = await this.eventService.resubmitEvent(id, userId);
    res.json(event);
  };

  // 搜尋活動
  // req.validatedQuery is set by validateRequest({ query: eventSchemas.search }) in eventRoutes
  searchEvents = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const criteria = (req.validatedQuery as SearchEventsQuery | undefined) ?? {};
    const events = await this.eventService.searchEvents(criteria);
    res.json(events);
  };

  // 記錄活動瀏覽量
  recordView = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const id = req.params.id as string;
      const ip = req.ip ?? 'unknown';

      const dedupKey = `view_dedup:${ip}:${id}`;
      if (cache.get(dedupKey) !== null) {
        res.status(204).send();
        return;
      }

      await this.eventService.incrementViewCount(id);
      cache.set(dedupKey, true, 60);
      res.status(204).send();
    } catch (error) {
      if (error instanceof Error && error.message.includes('No document to update')) {
        throw new AppError(404, 'EVENT_NOT_FOUND', 'Event not found');
      }
      throw error;
    }
  };

  // 取得熱門活動排行；req.validatedQuery is set by validateRequest({ query: eventSchemas.trending })
  getTrendingEvents = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { limit } = (req.validatedQuery as TrendingEventsQuery | undefined) ?? {};
    const events = await this.eventService.getTrendingEvents(limit ?? 10);
    res.json({ events, total: events.length });
  };

  // Public, no params: events whose reservation is upcoming or open
  getReservationEvents = async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
    const events = await this.eventService.getReservationEvents();
    const body: ReservationEventsResponse = { events, total: events.length };
    res.json(body);
  };

  // 新增：地圖資料 API
  getMapData = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const params: MapDataParams = {
      status: req.query.status as 'active' | 'upcoming' | 'all',
      bounds: req.query.bounds as string,
      zoom: req.query.zoom ? parseInt(req.query.zoom as string) : undefined,
      // 新增篩選參數
      search: req.query.search as string,
      artistId: req.query.artistId as string,
      region: req.query.region as string,
    };

    const userId = req.user?.uid;
    const result = await this.eventService.getMapData(params, userId);
    res.json(result);
  };
}
import { AppError } from '../utils/AppError';
