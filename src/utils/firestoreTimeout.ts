/** Firestore query timeout and retry wrappers (mitigates intermittent CORS errors) */

class FirestoreTimeoutError extends Error {
  constructor(timeout: number) {
    super(`Firestore query timed out after ${timeout}ms`);
    this.name = 'FirestoreTimeoutError';
  }
}

class FirestoreRetryError extends Error {
  readonly cause: Error;

  constructor(attempts: number, lastError: Error) {
    super(`Firestore query failed after ${attempts} attempts: ${lastError.message}`);
    this.name = 'FirestoreRetryError';
    this.cause = lastError;
  }
}

/** Timeout wrapper */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number = 15000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new FirestoreTimeoutError(timeoutMs));
      }, timeoutMs);
    }),
  ]);
}

/** Retry wrapper */
async function withRetry<T>(
  operation: () => Promise<T>,
  maxAttempts: number = 3,
  delayMs: number = 1000
): Promise<T> {
  let lastError: Error;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error as Error;
      console.warn(`Firestore operation attempt ${attempt}/${maxAttempts} failed:`, {
        error: lastError.message,
        attempt,
        willRetry: attempt < maxAttempts,
      });

      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
      }
    }
  }

  throw new FirestoreRetryError(maxAttempts, lastError);
}

/** Timeout and retry combined */
export function withTimeoutAndRetry<T>(
  operation: () => Promise<T>,
  options: {
    timeoutMs?: number;
    maxAttempts?: number;
    delayMs?: number;
  } = {}
): Promise<T> {
  const { timeoutMs = 15000, maxAttempts = 3, delayMs = 1000 } = options;

  return withRetry(() => withTimeout(operation(), timeoutMs), maxAttempts, delayMs);
}
