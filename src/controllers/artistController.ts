import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { ArtistService } from '../services/artistService';
import { ArtistFilterParams } from '../models/types';
import { toPublicArtist, toPublicArtists } from '../utils/artistSanitizer';

export class ArtistController {
  private artistService = new ArtistService();

  getAllArtists = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { status, createdBy, birthdayStartDate, birthdayEndDate, search, sortBy, sortOrder } =
      req.query;

    const filters: ArtistFilterParams = {
      status: status as 'approved' | 'pending' | 'rejected' | undefined,
      createdBy: createdBy as string | undefined,
      search: search as string | undefined,
      sortBy: sortBy as 'stageName' | 'coffeeEventCount' | 'createdAt' | 'birthday' | undefined,
      sortOrder: sortOrder as 'asc' | 'desc' | undefined,
    };

    if (birthdayStartDate && birthdayEndDate) {
      filters.birthdayWeek = {
        startDate: birthdayStartDate as string,
        endDate: birthdayEndDate as string,
      };
    }

    if (filters.createdBy && req.user) {
      if (filters.createdBy !== req.user.uid && req.user.role !== 'admin') {
        throw new AppError(403, 'FORBIDDEN', 'Permission denied');
      }
    }

    // 如果沒有提供 status，預設為 'approved'（只顯示已審核通過的藝人）
    if (!filters.status) {
      filters.status = 'approved';
    }

    // 安全性：非管理員一律只能查詢 approved 狀態的藝人，
    // 避免未登入或一般使用者透過 status 參數拿到 pending/rejected 等未公開資料
    if (filters.status !== 'approved' && req.user?.role !== 'admin') {
      filters.status = 'approved';
    }

    const artists = await this.artistService.getArtistsWithFilters(filters);

    // 管理員或查詢自己投稿（createdBy 已通過上方權限檢查）屬於已授權讀取，
    // 保留 createdBy/createdByEmail/rejectedReason；其餘（未登入或查他人）一律過濾
    const isAuthorizedForFullData =
      req.user?.role === 'admin' || (!!filters.createdBy && filters.createdBy === req.user?.uid);
    res.json(isAuthorizedForFullData ? artists : toPublicArtists(artists));
  };

  createArtist = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { stageName, stageNameZh, groupNames, realName, birthday, profileImage, submitterEmail } =
      req.body;
    const userId = req.user.uid;
    const userEmail = req.user.email || submitterEmail || '';

    if (!stageName) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Stage name is required', 'stageName');
    }

    const artist = await this.artistService.createArtist(
      {
        stageName,
        stageNameZh,
        groupNames,
        realName,
        birthday,
        profileImage,
      },
      userId,
      userEmail
    );

    // Never echo the submitter's email back to the client
    const publicArtist = { ...artist };
    delete publicArtist.createdByEmail;
    res.status(201).json(publicArtist);
  };

  reviewArtist = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const { status, reason, adminUpdate } = req.body;

    if (!['approved', 'rejected', 'exists'].includes(status)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid status', 'status');
    }

    const artist = await this.artistService.updateArtistStatus(id, status, reason, adminUpdate);
    res.json(artist);
  };

  approveArtist = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const { adminUpdate } = req.body; // 支援管理員更新團名
    const artist = await this.artistService.updateArtistStatus(
      id,
      'approved',
      undefined,
      adminUpdate
    );
    res.json(artist);
  };

  batchReviewArtists = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { updates } = req.body;

    const artists = await this.artistService.batchUpdateArtistStatus(updates);

    res.json(artists);
  };

  rejectArtist = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const { reason } = req.body; // 從 request body 取得拒絕原因
    const artist = await this.artistService.updateArtistStatus(id, 'rejected', reason);
    res.json(artist);
  };

  getArtistById = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const artist = await this.artistService.getArtistById(id);

    if (!artist) {
      throw new AppError(404, 'ARTIST_NOT_FOUND', 'Artist not found');
    }

    // Admin or owner keeps private fields; !!createdBy stops legacy docs without it matching an anonymous request
    const isAuthorizedForFullData =
      req.user?.role === 'admin' || (!!artist.createdBy && artist.createdBy === req.user?.uid);
    res.json(isAuthorizedForFullData ? artist : toPublicArtist(artist));
  };

  updateArtist = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const { stageName, stageNameZh, groupNames, realName, birthday, profileImage } = req.body;
    const userId = req.user.uid;
    const userRole = req.user.role;

    const artist = await this.artistService.updateArtist(
      id,
      {
        stageName,
        stageNameZh,
        groupNames,
        realName,
        birthday,
        profileImage,
      },
      userId,
      userRole
    );

    res.json(artist);
  };

  resubmitArtist = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.user.uid;

    const artist = await this.artistService.resubmitArtist(id, userId);
    res.json(artist);
  };

  deleteArtist = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const id = req.params.id as string;
    await this.artistService.deleteArtist(id);
    res.json({ message: 'Artist deleted successfully' });
  };

  getTopArtists = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const limitParam = req.query.limit;
    const limit = limitParam ? parseInt(limitParam as string, 10) : 10;

    if (isNaN(limit) || limit < 1) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid limit parameter', 'limit');
    }

    const artists = await this.artistService.getTopArtistsByUpcomingEvents(limit);
    res.json(toPublicArtists(artists));
  };
}
import { AppError } from '../utils/AppError';
