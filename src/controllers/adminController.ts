import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { AdminService, AdminQueryParams, AdminVenueQueryParams } from '../services/adminService';
import { ArtistService } from '../services/artistService';

export class AdminController {
  private adminService = new AdminService();
  private artistService = new ArtistService();

  getEvents = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      res.json(await this.adminService.getAdminEvents(req.validatedQuery as AdminQueryParams));
    } catch (err) {
      console.error('[AdminController] getEvents error:', err);
      throw err;
    }
  };

  getArtists = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    res.json(await this.adminService.getAdminArtists(req.validatedQuery as AdminQueryParams));
  };

  getVenues = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    res.json(await this.adminService.getAdminVenues(req.validatedQuery as AdminVenueQueryParams));
  };

  deleteArtistsBatch = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const { ids } = req.body as { ids: string[] };
    res.json(await this.artistService.deleteArtistsBatch(ids));
  };
}
