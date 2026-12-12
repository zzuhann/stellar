import { Request, Response } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest } from '../middleware/auth';
import { VenueService } from '../services/venueService';
import * as venuePlaceReselectService from '../services/venuePlaceReselectService';
import { venueSchemas } from '../middleware/validation';
import {
  CreateVenueData,
  CreateVenueSubmissionData,
  VenueBatchReviewItem,
  VenueBatchStatusItem,
  VenueFilterParams,
} from '../models/types';
import { sendVenueSubmissionNotification } from '../services/emailService';
import { dedupView } from '../utils/dedupView';
import { AppError } from '../utils/AppError';
import { VENUE_TAG_GROUPS, VENUE_TAGS } from '../constants/venueTags';

// req.validatedQuery 在 route 層由 validateRequest({ query: venueSchemas.getVenues })
// 寫入，已完成格式驗證與型別轉換（limit/page 已是 number、region 已正規化為合法地區）；
// 這裡用同一份 schema 推導型別，而不是對 req.query（Express 的 ParsedQs）逐欄位 `as` 轉型。
type GetVenuesQuery = z.infer<typeof venueSchemas.getVenues>;

// Dictionary is a constant; build the public shape once
const PUBLIC_TAG_DICTIONARY = {
  groups: VENUE_TAG_GROUPS,
  tags: VENUE_TAGS.filter(t => t.active).map(({ active: _active, ...tag }) => tag),
};

export class VenueController {
  private venueService = new VenueService();

  createVenue = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const data = req.body as CreateVenueData;
    const venue = await this.venueService.createVenue(data);
    res.status(201).json(venue);
  };

  createVenueSubmission = async (req: Request, res: Response): Promise<void> => {
    const data = req.body as CreateVenueSubmissionData;
    const venue = await this.venueService.createVenueSubmission(data);
    void sendVenueSubmissionNotification(venue.name);
    res.status(201).json(venue);
  };

  getTagDictionary = (_req: Request, res: Response): void => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(PUBLIC_TAG_DICTIONARY);
  };

  // 注意：region/capacityRange/search/sort/limit/page/status 的格式驗證
  // 由 route 層的 validateRequest({ query: venueSchemas.getVenues }) 保證，
  // 這裡只做「已驗證資料 → VenueFilterParams」的映射與業務規則（非格式）判斷。
  getVenues = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { region, capacityRange, search, sort, status, limit, page, lat, lng } =
      (req.validatedQuery as GetVenuesQuery | undefined) ?? {};

    const params: VenueFilterParams = {
      region: region ? (Array.isArray(region) ? region : [region]) : undefined,
      capacityRange,
      search,
      sort,
      limit,
      // page 僅用於一般（非 random）查詢；random 模式不套用分頁，即使有帶也忽略
      page: sort !== 'random' ? page : undefined,
      // 安全性：非管理員一律只能查詢 active 狀態的場地，
      // 避免未登入或一般使用者透過 status 參數拿到 pending/rejected/inactive/all 等未公開資料
      status: status && status !== 'active' && req.user?.role !== 'admin' ? 'active' : status,
      // lat/lng 在 sort=distance 時必有值（schema refine 保證）；這裡的檢查只是 TS narrowing
      userCoords:
        sort === 'distance' && lat !== undefined && lng !== undefined ? { lat, lng } : undefined,
    };

    const result = await this.venueService.getVenues(params);

    if (Array.isArray(result)) {
      res.json({ venues: result });
    } else {
      res.json(result);
    }
  };

  getVenueById = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = String(req.params.id ?? '');
    const venue = await this.venueService.getVenueById(id);

    if (!venue) {
      throw new AppError(404, 'VENUE_NOT_FOUND', 'Venue not found');
    }

    res.json(venue);
  };

  recordView = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const id = String(req.params.id ?? '');
      await dedupView('venue_view_dedup', req.ip, id, () =>
        this.venueService.incrementViewCount(id)
      );
      res.status(204).send();
    } catch (error) {
      if (error instanceof Error && error.message.includes('No document to update')) {
        throw new AppError(404, 'VENUE_NOT_FOUND', 'Venue not found');
      }
      throw error;
    }
  };

  updateVenue = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { id } = req.params;
    const updated = await this.venueService.updateVenue(id as string, req.body);

    if (!updated) {
      throw new AppError(404, 'VENUE_NOT_FOUND', 'Venue not found');
    }

    res.json({ message: 'Venue updated' });
  };

  deleteVenue = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { id } = req.params;
    const found = await this.venueService.deactivateVenue(id as string);

    if (!found) {
      throw new AppError(404, 'VENUE_NOT_FOUND', 'Venue not found');
    }

    res.status(200).json({ message: 'Venue deactivated' });
  };

  getAdminVenueById = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { id } = req.params;
    const venue = await this.venueService.getAdminVenueById(id as string);

    if (!venue) {
      throw new AppError(404, 'VENUE_NOT_FOUND', 'Venue not found');
    }

    res.json(venue);
  };

  previewPlaceReselect = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { placeId } = req.body as z.infer<typeof venueSchemas.placeReselect>;
    res.json(await venuePlaceReselectService.preview(String(req.params.id), placeId));
  };

  applyPlaceReselect = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { placeId, addressChoice } = req.body as z.infer<typeof venueSchemas.placeReselect>;
    res.json(await venuePlaceReselectService.apply(String(req.params.id), placeId, addressChoice));
  };

  batchReview = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { updates } = req.body as { updates: VenueBatchReviewItem[] };
    const processed = await this.venueService.batchReview(updates);
    res.json({ message: 'Batch review completed', processed });
  };

  batchStatus = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { updates } = req.body as { updates: VenueBatchStatusItem[] };
    const processed = await this.venueService.batchStatus(updates);
    res.json({ message: 'Batch status update completed', processed });
  };

  permanentDeleteVenue = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { id } = req.params;
    const result = await this.venueService.permanentDeleteVenue(id as string);

    if (result === 'not_found') {
      throw new AppError(404, 'VENUE_NOT_FOUND', 'Venue not found');
    }
    if (result === 'has_events') {
      res.status(400).json({
        error:
          'Cannot permanently delete a venue that has associated events. Remove event associations first.',
        code: 'VENUE_HAS_EVENTS',
      });
      return;
    }

    res.status(200).json({ message: 'Venue permanently deleted' });
  };
}
