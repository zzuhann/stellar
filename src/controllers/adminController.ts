import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { AdminService, AdminQueryParams, AdminVenueQueryParams } from '../services/adminService';
import { ArtistService } from '../services/artistService';

export class AdminController {
  private adminService: AdminService;
  private artistService: ArtistService;

  constructor() {
    this.adminService = new AdminService();
    this.artistService = new ArtistService();
  }

  getEvents = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const params = req.validatedQuery as AdminQueryParams;

      const result = await this.adminService.getAdminEvents(params);
      res.json(result);
    } catch (err) {
      console.error('[AdminController] getEvents error:', err);
      next(err);
    }
  };

  getArtists = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const params = req.validatedQuery as AdminQueryParams;

      const result = await this.adminService.getAdminArtists(params);
      res.json(result);
    } catch (err) {
      next(err);
    }
  };

  getVenues = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const params = req.validatedQuery as AdminVenueQueryParams;

      const result = await this.adminService.getAdminVenues(params);
      res.json(result);
    } catch (err) {
      next(err);
    }
  };

  deleteArtistsBatch = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const { ids } = req.body as { ids: string[] };
      const result = await this.artistService.deleteArtistsBatch(ids);
      res.json(result);
    } catch (err) {
      next(err);
    }
  };
}
