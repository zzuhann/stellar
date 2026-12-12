import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { ImportService } from '../services/importService';
import { ImageService } from '../services/imageService';
import { hasR2Config } from '../config/r2-client';

export class ImportController {
  private importService = new ImportService();
  private imageService = new ImageService();

  // 貼文文案原文 → Gemini 結構化解析
  // 預期內的業務失敗由 service 回傳 success:false；未預期例外交給全域 error handler，
  // 不要包成「AI 服務暫時無法使用」，否則會把 server error 誤報成 Gemini 額度/服務問題。
  parseCaption = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({
        success: false,
        error: 'AI parsing service unavailable',
        code: 'SERVICE_UNAVAILABLE',
      });
      return;
    }

    const { caption } = req.body as { caption: string };
    const result = await this.importService.parseCaption(caption);
    res.status(200).json(result);
  };

  // 外部圖片網址 → 伺服器抓取後跑既有驗證＋R2 上傳，回傳 R2 網址
  // 同上：預期內的業務失敗（SSRF 擋下、格式不符、檔案過大等）由 service 回傳 success:false。
  fetchImage = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (!hasR2Config) {
      res.status(503).json({
        success: false,
        error: 'Image upload service unavailable',
        code: 'SERVICE_UNAVAILABLE',
      });
      return;
    }

    const { imageUrl } = req.body as { imageUrl: string };
    const result = await this.imageService.uploadImageFromUrl(imageUrl);

    if (result.success) {
      res.status(200).json({
        success: true,
        imageUrl: result.imageUrl,
        filename: result.filename,
      });
    } else {
      res.status(400).json({
        success: false,
        error: result.error,
        reason: result.reason,
        code: 'IMAGE_IMPORT_FAILED',
      });
    }
  };
}
