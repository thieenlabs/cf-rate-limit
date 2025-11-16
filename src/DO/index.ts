import { MiddlewareHandler, Context } from 'hono';
import { DORateLimit, RateLimitStatus } from '../types';
import { makeKey } from '../utils';

/**
 * Create URL for Durable Object call with cache buster
 */
const makeUrl = (window: number, max: number): string => {
  const timestamp = Date.now();
  return `https://limiter.internal?window=${window}&max=${max}&t=${timestamp}`;
};

/**
 * Add rate limit headers with validation
 */
const addHeaders = (c: Context, result: RateLimitStatus): void => {
  try {
    c.res.headers.set('X-RateLimit-Limit', result.limit.toString());
    c.res.headers.set('X-RateLimit-Remaining', Math.max(0, result.remaining).toString());
    c.res.headers.set('X-RateLimit-Reset', Math.ceil(result.resetAt / 1000).toString());
    
    const resetAfter = Math.max(0, Math.ceil((result.resetAt - Date.now()) / 1000));
    c.res.headers.set('X-RateLimit-Reset-After', resetAfter.toString());
    c.res.headers.set('X-RateLimit-Policy', 'sliding-window');
  } catch (error) {
    console.warn('Failed to set DO rate limit headers:', error);
  }
};

/**
 * Create 429 error response with additional information
 */
const error429 = (c: Context, message: string, result: RateLimitStatus) => {
  const retryAfter = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
  
  c.res.headers.set('Retry-After', retryAfter.toString());
  
  return c.json({
    error: message,
    limit: result.limit,
    remaining: 0,
    resetAt: new Date(result.resetAt).toISOString(),
    retryAfter,
    policy: 'sliding-window'
  }, 429);
};

/**
 * Call Durable Object with timeout and error handling
 */
const callDO = async (
  doNamespace: DurableObjectNamespace,
  key: string,
  window: number,
  max: number,
  timeout = 5000
): Promise<RateLimitStatus> => {
  const id = doNamespace.idFromName(key);
  const stub = doNamespace.get(id);
  
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  
  try {
    const res = await stub.fetch(makeUrl(window, max), {
      signal: controller.signal,
    });
    
    clearTimeout(timeoutId);
    
    if (!res.ok) {
      throw new Error(`DO returned ${res.status}: ${await res.text().catch(() => 'Unknown error')}`);
    }
    
    const result = await res.json() as any;
    
    // Validate response structure
    if (typeof result.allowed !== 'boolean' || 
        typeof result.limit !== 'number' ||
        typeof result.remaining !== 'number' ||
        typeof result.resetAt !== 'number') {
      throw new Error('Invalid DO response format');
    }
    
    return result as RateLimitStatus;
  } catch (error) {
    clearTimeout(timeoutId);
    
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`DO call timeout after ${timeout}ms`);
    }
    throw error;
  }
};

/**
 * Validate rate limiting configuration parameters
 */
const validateConfiguration = (window: number, max: number): boolean => {
  return window > 0 && window <= 86400 && max > 0 && max <= 1000000;
};

/**
 * Durable Object-based rate limiter middleware with improved reliability
 * Uses sliding window algorithm for precise rate limiting
 */
export function rateLimitDO<T extends { Bindings: any }>({
  window,
  max,
  do: doBinding,
  keyMaker = makeKey,
  message = 'Too many requests',
  headers = true,
}: DORateLimit<T>): MiddlewareHandler {
  // Validate configuration at creation time
  if (!validateConfiguration(window, max)) {
    throw new Error(`Invalid rate limit config: window=${window}, max=${max}`);
  }

  return async (c: Context<T>, next) => {
    const startTime = Date.now();
    
    try {
      const doNS = c.env[doBinding] as DurableObjectNamespace;
      if (!doNS) {
        console.error(`DO binding '${String(doBinding)}' not found`);
        return c.text('Service temporarily unavailable', 503);
      }

      const key = keyMaker(c);
      let result: RateLimitStatus;
      
      try {
        result = await callDO(doNS, key, window, max);
      } catch (error) {
        const duration = Date.now() - startTime;
        console.warn('DO call failed, falling back to allow:', {
          error: error instanceof Error ? error.message : String(error),
          duration,
          key,
        });
        
        // Graceful degradation: allow requests with warning header
        if (headers) {
          c.res.headers.set('X-RateLimit-Status', 'degraded');
          c.res.headers.set('X-RateLimit-Limit', max.toString());
          c.res.headers.set('X-RateLimit-Remaining', '0');
        }
        
        await next();
        return;
      }

      if (headers) addHeaders(c, result);
      
      if (!result.allowed) {
        return error429(c, message, result);
      }

      await next();
      
    } catch (error) {
      const duration = Date.now() - startTime;
      console.error('DO middleware error:', {
        error: error instanceof Error ? error.message : String(error),
        duration,
        key: keyMaker(c),
      });
      
      // Fail-open strategy with monitoring headers
      if (headers) {
        c.res.headers.set('X-RateLimit-Status', 'error');
      }
      await next();
    }
  };
}