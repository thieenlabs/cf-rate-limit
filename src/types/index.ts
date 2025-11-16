import { Context } from 'hono';

/**
 * Rate limit data structure stored in KV storage
 */
export type RateLimitData = {
  /** Current request count in the window */
  count: number;
  /** Window expiration timestamp in milliseconds */
  expires: number;
};

/**
 * Rate limit check result from Durable Object
 */
export type RateLimitStatus = {
  /** Whether the request is allowed */
  allowed: boolean;
  /** Maximum requests allowed in the window */
  limit: number;
  /** Remaining requests available */
  remaining: number;
  /** Timestamp when the window resets */
  resetAt: number;
};

/**
 * Function signature for generating unique keys
 * Used to identify different clients/users for rate limiting
 */
export type KeyMaker = (c: Context) => string;

/**
 * Configuration options for KV-based rate limiter
 */
export interface KVRateLimit<T extends { Bindings: any }> {
  /** Time window in seconds (1-86400) */
  window: number;
  /** Maximum requests per window (1-1000000) */
  max: number;
  /** KV namespace binding name from wrangler.toml */
  kv: keyof T['Bindings'];
  /** Custom key generator function (defaults to IP-based) */
  keyMaker?: KeyMaker;
  /** Custom error message for rate limit exceeded */
  message?: string;
}

/**
 * Configuration options for Durable Objects-based rate limiter
 */
export interface DORateLimit<T extends { Bindings: any }> {
  /** Time window in seconds (1-86400) */
  window: number;
  /** Maximum requests per window (1-1000000) */
  max: number;
  /** Durable Object namespace binding name from wrangler.toml */
  do: keyof T['Bindings'];
  /** Custom key generator function (defaults to IP-based) */
  keyMaker?: KeyMaker;
  /** Custom error message for rate limit exceeded */
  message?: string;
  /** Whether to include rate limit headers in response */
  headers?: boolean;
}