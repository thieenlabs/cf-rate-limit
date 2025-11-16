/**
 * Rate Limit CF - Professional rate limiting for Cloudflare Workers
 * 
 * Provides both KV-based (simple) and Durable Objects-based (precise) 
 * rate limiting middleware for Hono applications.
 * 
 * @version 2.0.0
 * @author ThienLabs
 * @license MIT
 */

// KV-based rate limiter (simple fixed-window algorithm)
export { rateLimit } from './KV';

// Durable Objects rate limiter (precise sliding-window algorithm)
export { RateLimiterDO } from './DO/config';
export { rateLimitDO } from './DO';

// TypeScript type definitions
export type { 
  KVRateLimit, 
  DORateLimit, 
  RateLimitData,
  RateLimitStatus,
  KeyMaker 
} from './types';
