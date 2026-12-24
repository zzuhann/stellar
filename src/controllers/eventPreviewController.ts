import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { EventPreviewService } from '../services/eventPreviewService';
import { AppError } from '../utils/AppError';

export class EventPreviewController {
  private previewService: EventPreviewService;

  constructor() {
    this.previewService = new EventPreviewService();
  }

  // Public, no login. Always 200: state tells the page what to render.
  getPreview = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    res.set('X-Robots-Tag', 'noindex');
    res.set('Cache-Control', 'no-store');
    const key = typeof req.query.k === 'string' ? req.query.k : undefined;
    res.json(await this.previewService.getPreview(req.params.id as string, key));
  };

  // Public, no login. 409 PREVIEW_LINK_INVALID when the link no longer works.
  publish = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    res.set('X-Robots-Tag', 'noindex');
    const { k } = req.body as { k: string };
    res.json(await this.previewService.publish(req.params.id as string, k));
  };

  // Google sign-in only: anonymous (guest) and other providers get 403 and the link stays valid.
  claim = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    res.set('X-Robots-Tag', 'noindex');
    const user = req.user!;
    // A claim by an admin would leave the event admin-owned (link still live, card still
    // "waiting for host") while mailing "host claimed"; checked first so admins aren't sent to Google
    if (user.role === 'admin') {
      throw new AppError(403, 'PREVIEW_CLAIM_ADMIN', '管理員帳號不能認領活動');
    }
    if (user.signInProvider !== 'google.com') {
      throw new AppError(403, 'PREVIEW_CLAIM_GOOGLE_REQUIRED', '請使用 Google 帳號登入後再認領');
    }
    const { k } = req.body as { k: string };
    res.json(
      await this.previewService.claim(req.params.id as string, k, {
        uid: user.uid,
        email: user.email,
      })
    );
  };

  // Admin only: new previewKey, old link stops working.
  regenerateKey = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    res.json(await this.previewService.regenerateKey(req.params.id as string));
  };
}
