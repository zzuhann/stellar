import dotenv from 'dotenv';
dotenv.config();

import * as Sentry from '@sentry/node';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { makeLimiter } from './middleware/makeLimiter';
import fs from 'fs';
import path from 'path';
import YAML from 'yaml';
import swaggerUi from 'swagger-ui-express';
import routes from './routes';
import { requireDocsAuth } from './middleware/docsAuth';
import { AppError, normalizeError } from './utils/AppError';
import { redactCoordsFromUrl } from './utils/privacyRedaction';

const app = express();

// 信任 proxy（修復 rate limiter ValidationError）
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// API 文件（Swagger UI）：僅正確帳密可存取，獨立於下方全域的 helmet/CORS/rate limit
// 以 Basic Auth 作為唯一關卡（不受動態 IP 影響）
const openapiPath = path.join(process.cwd(), 'openapi.yaml');
if (fs.existsSync(openapiPath)) {
  const openapiDocument = YAML.parse(fs.readFileSync(openapiPath, 'utf8'));
  app.use(
    '/api/docs',
    helmet({ contentSecurityPolicy: false }),
    requireDocsAuth,
    swaggerUi.serve,
    swaggerUi.setup(openapiDocument)
  );
} else {
  console.warn(`openapi.yaml not found at ${openapiPath}, skipping /api/docs`);
}

// 安全中介軟體
app.use(
  helmet({
    // 允許跨域請求資源（為了支援圖片上傳和顯示）
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

// Rate Limiting - 放寬限制以避免正常使用受阻
app.use(makeLimiter(1000, 'requests'));

// Places autocomplete is called often; its own counter also keeps RateLimit-* headers at 2000 for /api/places
app.use('/api/places', makeLimiter(2000, 'places requests'));

const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL] : []),
  ...(process.env.ADDITIONAL_CORS_ORIGINS ? process.env.ADDITIONAL_CORS_ORIGINS.split(',') : []),
];

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      if (/^https:\/\/stellar-.*-zzuhanns-projects\.vercel\.app$/.test(origin)) {
        return callback(null, true);
      }

      if (process.env.NODE_ENV === 'development') {
        return callback(null, true);
      }

      // 生產環境拒絕未授權的來源（用 AppError 讓全域錯誤處理回 403，而不是落成 500 污染 Sentry）
      console.warn(`CORS: Origin ${origin} not in allowed list:`, allowedOrigins);
      return callback(new AppError(403, 'CORS_NOT_ALLOWED', 'Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'x-request-id',
      'x-session-id',
    ],
  })
);

// Override morgan's :url so lat/lng query params never reach the request log (location PII).
morgan.token('url', (req: express.Request) => redactCoordsFromUrl(req.originalUrl));
app.use(morgan('combined'));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

app.get('/', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

app.use('/api', routes);

Sentry.setupExpressErrorHandler(app);

app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const appError = normalizeError(err);
  if (err instanceof AppError || appError.code !== 'INTERNAL_ERROR') {
    res.status(appError.statusCode).json({
      error: appError.message,
      code: appError.code,
      ...(appError.field ? { field: appError.field } : {}),
      ...(appError.details !== undefined ? { details: appError.details } : {}),
    });
    return;
  }

  console.error('=== Unhandled Error ===', {
    timestamp: new Date().toISOString(),
    method: req.method,
    path: req.path,
    origin: req.headers.origin,
    userAgent: req.headers['user-agent'],
    errorName: err.name,
    errorMessage: err.message,
    errorStack: err.stack,
    isPotentialTimeoutError: err.message.includes('timeout') || err.message.includes('ECONNRESET'),
    isFirestoreError: err.message.includes('Firestore') || err.message.includes('GRPC'),
    isR2Error: err.message.includes('S3') || err.message.includes('AWS'),
  });
  Sentry.captureException(err);

  // 確保 CORS headers 被設置，避免錯誤被誤判為 CORS 問題
  const origin = req.headers.origin;
  if (origin && (allowedOrigins.includes(origin) || process.env.NODE_ENV === 'development')) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Access-Control-Allow-Credentials', 'true');
  }

  const isProduction = process.env.NODE_ENV === 'production';

  res.status(500).json({
    error: 'Internal server error',
    message: isProduction ? 'Something went wrong' : err.message,
    ...(isProduction ? {} : { stack: err.stack }), // 開發環境才顯示 stack trace
    code: 'INTERNAL_ERROR',
  });
});

app.use('/{*splat}', (_req, res) => {
  res.status(404).json({ error: 'Route not found', code: 'ROUTE_NOT_FOUND' });
});

export default app;
