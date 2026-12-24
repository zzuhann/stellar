import { Router } from 'express';
import { AdminController } from '../controllers/adminController';
import { EventPreviewController } from '../controllers/eventPreviewController';
import { authenticateToken, requireAdmin } from '../middleware/auth';
import { validateRequest, adminSchemas } from '../middleware/validation';

const router = Router();
const adminController = new AdminController();
const eventPreviewController = new EventPreviewController();

router.get(
  '/events',
  authenticateToken,
  requireAdmin,
  validateRequest({ query: adminSchemas.listQuery }),
  adminController.getEvents
);
router.get(
  '/artists',
  authenticateToken,
  requireAdmin,
  validateRequest({ query: adminSchemas.listQuery }),
  adminController.getArtists
);
router.get(
  '/venues',
  authenticateToken,
  requireAdmin,
  validateRequest({ query: adminSchemas.venueListQuery }),
  adminController.getVenues
);
router.delete(
  '/artists/batch',
  authenticateToken,
  requireAdmin,
  validateRequest({ body: adminSchemas.batchDeleteArtists }),
  adminController.deleteArtistsBatch
);
// 重新產生匯入活動的預覽連結 key，舊連結立即失效
router.post('/events/:id/preview-key', authenticateToken, requireAdmin, (req, res) =>
  eventPreviewController.regenerateKey(req, res)
);

export default router;
