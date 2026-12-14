import rateLimit from 'express-rate-limit';

export const venuesListLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many venue list requests, please try again later', code: 'RATE_LIMITED' },
});

// Same limits as the list, but its own counter so dictionary fetches don't eat list quota
export const venueTagDictionaryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many tag dictionary requests, please try again later',
    code: 'RATE_LIMITED',
  },
});

export const venueDetailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many venue detail requests, please try again later',
    code: 'RATE_LIMITED',
  },
});

export const eventViewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many event view requests, please try again later', code: 'RATE_LIMITED' },
});

export const venueViewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many venue view requests, please try again later', code: 'RATE_LIMITED' },
});

export const venueSubmissionImageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  skipFailedRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many image uploads, please try again later', code: 'RATE_LIMITED' },
});

export const venueSubmissionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  skipFailedRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many venue submissions, please try again later', code: 'RATE_LIMITED' },
});

export const venueSubmissionPlacesLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many place searches, please try again later', code: 'RATE_LIMITED' },
});

// 貼文匯入輔助（僅限 admin）：非規則強制要求（端點本身已需要登入），
// 純粹防呆，避免 token 外流或誤觸發造成 Gemini/R2 費用暴增，見 design-backend.md
export const importParseCaptionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many caption parse requests, please try again later',
    code: 'RATE_LIMITED',
  },
});

export const importFetchImageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many image fetch requests, please try again later', code: 'RATE_LIMITED' },
});

// 每次呼叫都會打 Google Places，限流是為了守配額
export const venuePlaceReselectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many place reselect requests, please try again later',
    code: 'RATE_LIMITED',
  },
});

// The contact form emails whatever address the caller types; cap sends so it can't be used as a mailer
export const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  skipFailedRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many contact submissions, please try again later', code: 'RATE_LIMITED' },
});

// Host preview link (no login): reads are cheap, but cap guessing and repeat clicks
export const eventPreviewReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many preview requests, please try again later', code: 'RATE_LIMITED' },
});

export const eventPreviewPublishLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many publish requests, please try again later', code: 'RATE_LIMITED' },
});
