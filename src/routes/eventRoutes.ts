import { Router } from 'express';
import { EventController } from '../controllers/eventController';
import { authenticateToken, requireAdmin, optionalAuthenticate } from '../middleware/auth';
import { eventViewLimiter } from '../middleware/rateLimiters';
import { validateRequest, eventSchemas } from '../middleware/validation';

const router = Router();
const eventController = new EventController();

// 公開路由（使用 optionalAuthenticate 來支援 checkFavorite 參數）
router.get('/', optionalAuthenticate, eventController.getActiveEvents);
router.get('/map-data', optionalAuthenticate, eventController.getMapData);
router.get(
  '/search',
  validateRequest({ query: eventSchemas.search }),
  eventController.searchEvents
);
router.get(
  '/trending',
  validateRequest({ query: eventSchemas.trending }),
  eventController.getTrendingEvents
);
router.get('/reservations', eventController.getReservationEvents);

// 公開路由 (動態參數路由放最後)
// 使用 optionalAuthenticate 來取得收藏狀態（如果已登入）
router.get('/:id', optionalAuthenticate, eventController.getEventById);
router.post('/:id/view', eventViewLimiter, eventController.recordView);

router.post(
  '/',
  authenticateToken,
  validateRequest({ body: eventSchemas.create }),
  eventController.createEvent
);
router.put(
  '/:id',
  authenticateToken,
  validateRequest({ body: eventSchemas.update }),
  eventController.updateEvent
);
router.patch('/:id/resubmit', authenticateToken, eventController.resubmitEvent);
router.delete('/:id', authenticateToken, eventController.deleteEvent);

router.get('/admin/pending', authenticateToken, requireAdmin, eventController.getPendingEvents);
router.put('/:id/approve', authenticateToken, requireAdmin, eventController.approveEvent);
router.put(
  '/:id/reject',
  authenticateToken,
  requireAdmin,
  validateRequest({ body: eventSchemas.reject }),
  eventController.rejectEvent
);
router.post(
  '/batch-review',
  authenticateToken,
  requireAdmin,
  validateRequest({ body: eventSchemas.batchReview }),
  eventController.batchReviewEvents
);

export default router;
