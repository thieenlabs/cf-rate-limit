import { RateLimitStatus } from '../types';
import { validateConfig, cleanTimes } from '../utils';

const STORAGE_KEY = 'timestamps';
const MAX_TIMESTAMPS = 10000; // Prevent memory bloat
const CLEANUP_THRESHOLD = 1000; // Trigger cleanup when over this many timestamps

/**
 * Parse request URL parameters with validation
 */
const parseRequestParameters = (request: Request): { window: number; max: number } => {
  try {
    const url = new URL(request.url);
    const window = Number(url.searchParams.get('window')) || 0;
    const max = Number(url.searchParams.get('max')) || 0;
    return { window, max };
  } catch {
    return { window: 0, max: 0 };
  }
};

/**
 * Create error response with appropriate headers
 */
const createErrorResponse = (message: string, status = 400): Response =>
  new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });

/**
 * Create successful rate limit response with optimization
 */
const createSuccessResponse = (
  allowed: boolean,
  max: number,
  timestamps: number[],
  now: number,
  window: number
): Response => {
  const remaining = Math.max(0, max - timestamps.length);
  const resetAt = timestamps.length > 0 ? timestamps[0] + window * 1000 : now + window * 1000;

  const result: RateLimitStatus = {
    allowed,
    limit: max,
    remaining,
    resetAt,
  };

  return new Response(JSON.stringify(result), {
    headers: { 
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
};

/**
 * Memory-optimized sliding window rate limiter
 * Durable Object implementation for high-precision rate limiting
 */
export class RateLimiterDO implements DurableObject {
  private times: number[] = [];
  private loaded = false;
  private lastCleanup = 0;

  constructor(private state: DurableObjectState) {}

  /**
   * Main fetch handler with memory management
   * Processes rate limit requests with sliding window algorithm
   */
  async fetch(request: Request): Promise<Response> {
    try {
      await this.loadIfNeeded();
      const { window, max } = parseRequestParameters(request);

      if (!validateConfig(window, max)) {
        return createErrorResponse('Invalid config: window 1-86400s, max 1-1000000');
      }

      const now = Date.now();
      const previousLength = this.times.length;

      // Periodic cleanup to prevent memory issues
      if (this.shouldCleanup(now)) {
        this.performMaintenance(now, window);
      }

      this.cleanExpired(now, window);
      const allowed = this.times.length < max;
      
      if (allowed) {
        this.addTimestamp(now);
        this.enforceMaxSize();
      }

      // Save only if data changed significantly
      if (this.shouldSave(previousLength)) {
        await this.saveAsync();
      }

      return createSuccessResponse(allowed, max, this.times, now, window);
    } catch (error) {
      console.error('RateLimiter error:', error);
      
      // Return conservative response on error
      return createErrorResponse('Service temporarily unavailable', 503);
    }
  }

  /**
   * Load state from storage with error handling
   * Only loads once per instance lifecycle
   */
  private async loadIfNeeded(): Promise<void> {
    if (this.loaded) return;
    
    try {
      const stored = await this.state.storage.get<number[]>(STORAGE_KEY);
      this.times = cleanTimes(stored);
      
      // Limit initial load size to prevent memory issues
      if (this.times.length > MAX_TIMESTAMPS) {
        this.times = this.times.slice(-MAX_TIMESTAMPS);
      }
    } catch (error) {
      console.warn('Failed to load storage, starting fresh:', error);
      this.times = [];
    }
    
    this.loaded = true;
    this.lastCleanup = Date.now();
  }

  /**
   * Asynchronous save to avoid blocking requests
   * Implements size limits to prevent storage bloat
   */
  private async saveAsync(): Promise<void> {
    try {
      // Limit what we save to prevent storage bloat
      const dataToSave = this.times.length > MAX_TIMESTAMPS 
        ? this.times.slice(-MAX_TIMESTAMPS) 
        : this.times;
        
      await this.state.storage.put(STORAGE_KEY, dataToSave);
    } catch (error) {
      console.error('Save operation failed:', error);
      // Don't throw - continue serving requests with fail-open strategy
    }
  }

  /**
   * Remove expired timestamps with performance optimization
   * Uses different strategies based on array size for better performance
   */
  private cleanExpired(now: number, window: number): void {
    const cutoff = now - window * 1000;
    const originalLength = this.times.length;
    
    // Optimization: for small arrays, use filter (simpler)
    if (originalLength < 1000) {
      this.times = this.times.filter(timestamp => timestamp > cutoff);
    } else {
      // For large arrays, find first valid index then slice (faster)
      let firstValidIndex = 0;
      for (let i = 0; i < this.times.length; i++) {
        if (this.times[i] > cutoff) {
          firstValidIndex = i;
          break;
        }
      }
      this.times = this.times.slice(firstValidIndex);
    }
  }

  /**
   * Add timestamp with deduplication
   * Prevents duplicate timestamps within the same millisecond
   */
  private addTimestamp(now: number): void {
    // Prevent duplicate timestamps within the same millisecond
    if (this.times.length === 0 || this.times[this.times.length - 1] !== now) {
      this.times.push(now);
    }
  }

  /**
   * Enforce maximum array size to prevent memory bloat
   */
  private enforceMaxSize(): void {
    if (this.times.length > MAX_TIMESTAMPS) {
      this.times = this.times.slice(-MAX_TIMESTAMPS);
    }
  }

  /**
   * Check if periodic cleanup should be performed
   */
  private shouldCleanup(now: number): boolean {
    return now - this.lastCleanup > 60000 && this.times.length > CLEANUP_THRESHOLD;
  }

  /**
   * Check if state should be saved based on changes
   */
  private shouldSave(previousLength: number): boolean {
    const currentLength = this.times.length;
    return Math.abs(currentLength - previousLength) > 0;
  }

  /**
   * Perform maintenance tasks including aggressive cleanup
   */
  private performMaintenance(now: number, window: number): void {
    this.cleanExpired(now, window * 2); // Clean more aggressively
    this.enforceMaxSize();
    this.lastCleanup = now;
  }
}