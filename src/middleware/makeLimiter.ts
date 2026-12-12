import rateLimit from 'express-rate-limit';

export const makeLimiter = (
  max: number,
  label: string,
  { windowMin = 15, skipFailedRequests }: { windowMin?: number; skipFailedRequests?: boolean } = {}
) =>
  rateLimit({
    windowMs: windowMin * 60 * 1000,
    max,
    ...(skipFailedRequests ? { skipFailedRequests } : {}),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: `Too many ${label}, please try again later`, code: 'RATE_LIMITED' },
  });
