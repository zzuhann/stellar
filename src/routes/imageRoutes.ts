import { Router } from 'express';
import { ImageController } from '../controllers/imageController';
import { authenticateToken } from '../middleware/auth';
import { uploadSingle } from '../middleware/upload';

const router = Router();
const imageController = new ImageController();

// 服務狀態檢查（公開路由）
router.get('/status', imageController.getServiceStatus);

// 需要登入的路由
router.post('/upload', authenticateToken, uploadSingle, imageController.uploadImage);

export default router;
