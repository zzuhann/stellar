import { Router } from 'express';
import { ImageController } from '../controllers/imageController';
import { authenticateToken } from '../middleware/auth';
import { uploadSingle } from '../middleware/upload';

const router = Router();
const imageController = new ImageController();

router.get('/status', imageController.getServiceStatus);

router.post('/upload', authenticateToken, uploadSingle, imageController.uploadImage);

export default router;
