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

// 需要登入的路由 (必須在 /:id 之前)
// Deprecated: 改用 GET /users/me/submissions/events 與 /users/me/submissions/artists
router.get('/me', authenticateToken, (_req, res) => {
  res.set('Deprecation', 'true');
  res.status(410).json({
    error:
      'This endpoint is removed. Use GET /users/me/submissions/events and GET /users/me/submissions/artists',
  });
});

// 公開路由 (動態參數路由放最後)
// 使用 optionalAuthenticate 來取得收藏狀態（如果已登入）
router.get('/:id', optionalAuthenticate, eventController.getEventById);
router.post('/:id/view', eventViewLimiter, eventController.recordView);

// 其他需要登入的路由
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

// 管理員專用路由
router.get('/admin/pending', authenticateToken, requireAdmin, eventController.getPendingEvents);
router.patch(
  '/:id/review',
  authenticateToken,
  requireAdmin,
  validateRequest({ body: eventSchemas.review }),
  eventController.reviewEvent
);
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
