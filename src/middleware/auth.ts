import { Request, Response, NextFunction } from 'express';
import { auth, db } from '../config/firebase';

export type AuthenticatedRequest = Request & {
  user?: {
    uid: string;
    email: string;
    role: 'user' | 'admin';
    // Firebase token's firebase.sign_in_provider, e.g. 'google.com' or 'anonymous'
    signInProvider?: string;
  };
};

export const authenticateToken = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      res.status(401).json({ error: 'Access token required', code: 'AUTH_TOKEN_MISSING' });
      return;
    }

    const decodedToken = await auth.verifyIdToken(token);

    // 從 Firestore 取得用戶角色
    const userDoc = await db.collection('users').doc(decodedToken.uid).get();
    const userData = userDoc.data();

    req.user = {
      uid: decodedToken.uid,
      email: decodedToken.email || '',
      role: userData?.role || 'user',
      signInProvider: decodedToken.firebase?.sign_in_provider,
    };

    next();
  } catch (error) {
    console.error('Token verification failed:', error);
    res.status(401).json({ error: 'Invalid token', code: 'AUTH_TOKEN_INVALID' });
  }
};

export const requireAdmin = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void => {
  if (!req.user || req.user.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required', code: 'ADMIN_REQUIRED' });
    return;
  }
  next();
};

// Optional 認證：嘗試解析 token，但不強制要求登入
export const optionalAuthenticate = async (
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      // 沒有 token，繼續但不設定 user 資料
      next();
      return;
    }

    const decodedToken = await auth.verifyIdToken(token);

    // 從 Firestore 取得用戶資料
    const userDoc = await db.collection('users').doc(decodedToken.uid).get();
    const userData = userDoc.data();

    req.user = {
      uid: decodedToken.uid,
      email: decodedToken.email || '',
      role: userData?.role || 'user',
    };

    next();
  } catch {
    // token 無效，繼續但不設定 user 資料
    next();
  }
};
