import { Context } from "hono";

/**
 * Get client IP from Cloudflare headers with fallbacks
 * Prioritizes cf-connecting-ip, then x-forwarded-for, then x-real-ip
 */
export const getIP = (c: Context): string => {
  // Prioritize Cloudflare headers
  const cfIP = c.req.raw.headers.get("cf-connecting-ip");
  if (cfIP && isValidIP(cfIP)) return cfIP;
  
  const forwardedFor = c.req.raw.headers.get("x-forwarded-for");
  if (forwardedFor) {
    // Take first IP from comma-separated list
    const firstIP = forwardedFor.split(',')[0].trim();
    if (isValidIP(firstIP)) return firstIP;
  }
  
  const realIP = c.req.raw.headers.get("x-real-ip");
  if (realIP && isValidIP(realIP)) return realIP;
  
  return "127.0.0.1";
};

/**
 * Validate IP address format (IPv4 and IPv6)
 */
const isValidIP = (ip: string): boolean => {
  const ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
  const ipv6Regex = /^(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$/;
  return ipv4Regex.test(ip) || ipv6Regex.test(ip);
};

/**
 * Generate rate limit key with namespace to avoid conflicts
 * Combines IP address with user agent hash for better differentiation
 */
export const makeKey = (c: Context): string => {
  const ip = getIP(c);
  const userAgent = c.req.raw.headers.get("user-agent")?.slice(0, 50) || "unknown";
  const hash = simpleHash(userAgent);
  return `rl:v2:${ip}:${hash}`;
};

/**
 * Simple hash function to differentiate clients with same IP
 */
const simpleHash = (str: string): string => {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash).toString(36);
};

/**
 * Check if number is valid and positive
 */
const isValidNumber = (n: number): boolean => 
  !Number.isNaN(n) && Number.isFinite(n) && n > 0;

/**
 * Check if window duration is valid (1 second to 24 hours)
 */
const isValidWindow = (w: number): boolean => w >= 1 && w <= 86400;

/**
 * Check if max requests limit is valid (1 to 1 million)
 */
const isValidMax = (m: number): boolean => m >= 1 && m <= 1000000;

/**
 * Validate rate limit configuration with detailed error logging
 */
export const validateConfig = (window: number, max: number): boolean => {
  if (!isValidNumber(window) || !isValidNumber(max)) {
    console.warn('Invalid rate limit numbers:', { window, max });
    return false;
  }
  
  if (!isValidWindow(window)) {
    console.warn('Invalid window duration (must be 1-86400 seconds):', window);
    return false;
  }
  
  if (!isValidMax(max)) {
    console.warn('Invalid max requests (must be 1-1000000):', max);
    return false;
  }
  
  return true;
};

/**
 * Check if timestamp is valid with reasonable time bounds
 */
const isValidTimestamp = (t: unknown): t is number => {
  if (typeof t !== "number") return false;
  if (!Number.isFinite(t) || t <= 0) return false;
  
  const now = Date.now();
  const maxPast = now - 86400000 * 7; // 7 days ago
  const maxFuture = now + 86400000; // 24 hours in future
  
  return t > maxPast && t <= maxFuture;
};

/**
 * Clean and validate timestamps array with size limits
 * Prevents memory issues by limiting array size to 10,000 entries
 */
export const cleanTimes = (data: unknown): number[] => {
  if (!Array.isArray(data)) return [];
  
  const cleaned = data.filter(isValidTimestamp).sort((a, b) => a - b);
  
  // Limit size to prevent memory issues
  return cleaned.length > 10000 ? cleaned.slice(-10000) : cleaned;
};

/**
 * Log performance metrics for slow operations
 * Helps identify bottlenecks in production
 */
export const logPerformance = (operation: string, startTime: number, metadata?: Record<string, any>) => {
  const duration = Date.now() - startTime;
  if (duration > 1000) { // Log operations slower than 1 second
    console.warn('Slow rate limit operation detected:', {
      operation,
      duration,
      ...metadata,
    });
  }
};
