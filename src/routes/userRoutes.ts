import { Router } from 'express';
import { UserController } from '../controllers/userController';
import { authenticateToken } from '../middleware/auth';

const router = Router();
const userController = new UserController();

router.use(authenticateToken);

router.put('/profile', userController.updateUserProfile);

router.get('/me/submissions/events', userController.getMySubmittedEvents);
router.get('/me/submissions/artists', userController.getMySubmittedArtists);

router.get('/favorites', userController.getFavorites);
router.post('/favorites', userController.addFavorite);
router.get('/favorites/:eventId/check', userController.checkFavorite);
router.delete('/favorites/:eventId', userController.removeFavorite);

export default router;
