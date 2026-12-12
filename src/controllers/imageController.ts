import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { ImageService } from '../services/imageService';

export class ImageController {
  private imageService = new ImageService();

  // 上傳圖片
  uploadImage = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    // 檢查是否有上傳檔案
    if (!req.file) {
      res.status(400).json({
        success: false,
        error: '未提供圖片檔案',
        code: 'VALIDATION_ERROR',
        field: 'file',
      });
      return;
    }

    // 上傳圖片
    const result = await this.imageService.uploadImage(req.file);

    if (result.success) {
      res.json({
        success: true,
        imageUrl: result.imageUrl,
        filename: result.filename,
      });
    } else {
      res.status(400).json({
        success: false,
        error: result.error,
        code: 'IMAGE_UPLOAD_FAILED',
      });
    }
  };

  // 檢查服務狀態
  getServiceStatus = (_req: AuthenticatedRequest, res: Response): void => {
    res.json(this.imageService.getServiceStatus());
  };
}
