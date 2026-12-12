import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { ImageService } from '../services/imageService';

export class ImageController {
  private imageService = new ImageService();

  uploadImage = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (!req.file) {
      res.status(400).json({
        success: false,
        error: '未提供圖片檔案',
        code: 'VALIDATION_ERROR',
        field: 'file',
      });
      return;
    }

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

  getServiceStatus = (_req: AuthenticatedRequest, res: Response): void => {
    try {
      const status = this.imageService.getServiceStatus();
      res.json(status);
    } catch {
      res.status(500).json({
        available: false,
        message: 'Service check failed',
        code: 'SERVICE_UNAVAILABLE',
      });
    }
  };
}
