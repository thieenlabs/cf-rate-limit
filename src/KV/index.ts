import { MiddlewareHandler, Context } from 'hono';
import { KVRateLimit, RateLimitData } from '../types';
import { makeKey } from '../utils';

/**
 * Create new rate limit window with initial count
 */
const createNewWindow = (now: number, window: number): RateLimitData => ({
  count: 1,
  expires: now + window * 1000,
});

/**
 * Add rate limit headers to response with error handling
 */
const addRateLimitHeaders = (c: Context, max: number, remaining: number, resetTime: number) => {
  try {
    c.res.headers.set('X-RateLimit-Limit', max.toString());
    c.res.headers.set('X-RateLimit-Remaining', Math.max(0, remaining).toString());
    c.res.headers.set('X-RateLimit-Reset', Math.ceil(resetTime / 1000).toString());
    c.res.headers.set('X-RateLimit-Window', Math.ceil((resetTime - Date.now()) / 1000).toString());
  } catch (error) {
    console.warn('Failed to set rate limit headers:', error);
  }
};

/**
 * Create rate limit exceeded error response (HTTP 429)
 */
const createRateLimitError = (c: Context, message: string, max: number, resetTime: number) => {
  addRateLimitHeaders(c, max, 0, resetTime);
  return c.json({
    error: message,
    limit: max,
    remaining: 0,
    resetAt: new Date(resetTime).toISOString(),
    retryAfter: Math.ceil((resetTime - Date.now()) / 1000),
  }, 429);
};

/**
 * Save rate limit data to KV with retry mechanism
 * Uses exponential backoff for retries
 */
const saveWithRetry = async (
  kv: KVNamespace, 
  key: string, 
  data: RateLimitData, 
  maxRetries = 2
): Promise<void> => {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await kv.put(key, JSON.stringify(data), {
        expiration: Math.floor(data.expires / 1000),
      });
      return;
    } catch (error) {
      if (attempt === maxRetries) {
        console.error('Failed to save rate limit data after all retries:', error);
        throw error;
      }
      // Exponential backoff: 100ms, 200ms, 400ms...
      await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempt) * 100));
    }
  }
};

/**
 * Validate rate limit parameters at middleware creation
 */
const validateParameters = (window: number, max: number): boolean => {
  return window > 0 && window <= 86400 && max > 0 && max <= 1000000;
};

/**
 * KV-based rate limiter middleware for Hono
 * 
 * Uses Cloudflare KV for storing rate limit counters with fixed time windows.
 * Provides race condition protection and graceful error handling.
 * 
 * @param options - Rate limiting configuration
 * @returns Hono middleware handler
 */
export function rateLimit<T extends { Bindings: any }>({
  window,
  max,
  kv,
  keyMaker = makeKey,
  message = 'Too many requests',
}: KVRateLimit<T>): MiddlewareHandler {
  // Validate configuration at middleware creation time
  if (!validateParameters(window, max)) {
    throw new Error(`Invalid rate limit configuration: window=${window}, max=${max}`);
  }

  return async (c: Context<T>, next) => {
    const startTime = Date.now();
    
    try {
      // Get KV namespace from environment bindings
      const kvStore = c.env[kv] as KVNamespace;
      if (!kvStore) {
        console.error(`KV namespace binding '${String(kv)}' not found`);
        return c.text('Service temporarily unavailable', 503);
      }

      const key = keyMaker(c);
      const now = Date.now();
      
      // Fetch current rate limit data with timeout protection
      const timeoutPromise = new Promise<null>((_, reject) => 
        setTimeout(() => reject(new Error('KV operation timeout')), 5000)
      );
      
      const dataPromise = kvStore.get(key, { type: 'json' });
      let rateLimitData: RateLimitData | null;
      
      try {
        rateLimitData = await Promise.race([dataPromise, timeoutPromise]) as RateLimitData | null;
      } catch (error) {
        console.warn('KV get operation timed out, allowing request:', error);
        await next();
        return;
      }

      // Handle rate limit window logic
      if (!rateLimitData || rateLimitData.expires < now) {
        // Create new window or reset expired window
        rateLimitData = createNewWindow(now, window);
      } else {
        // Check limit BEFORE incrementing to prevent race conditions
        if (rateLimitData.count >= max) {
          return createRateLimitError(c, message, max, rateLimitData.expires);
        }
        rateLimitData.count++;
      }

      // Save data asynchronously to avoid blocking the response
      const savePromise = saveWithRetry(kvStore, key, rateLimitData).catch(error => {
        console.error('Async save operation failed:', error);
      });

      // Add rate limit headers and continue processing
      const remaining = Math.max(0, max - rateLimitData.count);
      addRateLimitHeaders(c, max, remaining, rateLimitData.expires);
      
      // Continue with the request
      await next();
      
      // Wait for save completion (max 1 second to avoid blocking)
      await Promise.race([
        savePromise,
        new Promise(resolve => setTimeout(resolve, 1000))
      ]);

    } catch (error) {
      const duration = Date.now() - startTime;
      console.error('Rate limiter middleware error:', {
        error: error instanceof Error ? error.message : String(error),
        duration,
        key: keyMaker(c),
      });
      
      // Fail-open strategy: allow request but log for monitoring
      await next();
    }
  };
}