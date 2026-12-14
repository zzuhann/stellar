import { makeLimiter } from './makeLimiter';

export const venuesListLimiter = makeLimiter(180, 'venue list requests');

// Same limits as the list, but its own counter so dictionary fetches don't eat list quota
export const venueTagDictionaryLimiter = makeLimiter(180, 'tag dictionary requests');

export const venueDetailLimiter = makeLimiter(120, 'venue detail requests');

export const eventViewLimiter = makeLimiter(120, 'event view requests');

export const venueViewLimiter = makeLimiter(120, 'venue view requests');

export const venueSubmissionImageLimiter = makeLimiter(60, 'image uploads', {
  skipFailedRequests: true,
});

export const venueSubmissionLimiter = makeLimiter(5, 'venue submissions', {
  windowMin: 60,
  skipFailedRequests: true,
});

export const venueSubmissionPlacesLimiter = makeLimiter(300, 'place searches');

// 貼文匯入輔助（僅限 admin）：非規則強制要求（端點本身已需要登入），
// 純粹防呆，避免 token 外流或誤觸發造成 Gemini/R2 費用暴增，見 design-backend.md
export const importParseCaptionLimiter = makeLimiter(30, 'caption parse requests');

export const importFetchImageLimiter = makeLimiter(120, 'image fetch requests');

// 每次呼叫都會打 Google Places，限流是為了守配額
export const venuePlaceReselectLimiter = makeLimiter(30, 'place reselect requests');

// The contact form emails whatever address the caller types; cap sends so it can't be used as a mailer
export const contactLimiter = makeLimiter(5, 'contact submissions', {
  windowMin: 60,
  skipFailedRequests: true,
});
