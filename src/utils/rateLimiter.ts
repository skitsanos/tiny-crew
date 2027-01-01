/**
 * RateLimiter - Token bucket rate limiter for OpenAI API calls
 *
 * Supports:
 * - Requests per minute (RPM) limiting
 * - Tokens per minute (TPM) limiting
 * - Automatic queuing and retry
 */

import Logger from './logger';

/**
 * Rate limiter configuration
 */
export interface RateLimiterConfig {
    /** Maximum requests per minute (default: 60) */
    requestsPerMinute?: number;
    /** Maximum tokens per minute (default: 100,000) */
    tokensPerMinute?: number;
    /** Queue size at which `throwOnLimit` rejects new requests (default: 100) */
    maxQueueSize?: number;
    /** Reject requests once the queue is full instead of queueing them anyway (default: false) */
    throwOnLimit?: boolean;
}

/**
 * Token bucket for rate limiting
 */
interface TokenBucket {
    tokens: number;
    maxTokens: number;
    refillRate: number; // tokens per ms
    lastRefill: number;
}

/**
 * Queued request
 */
interface QueuedRequest<T> {
    execute: () => Promise<T>;
    resolve: (value: T) => void;
    reject: (error: Error) => void;
    estimatedTokens: number;
    timestamp: number;
}

/**
 * Rate limiter statistics
 */
export interface RateLimiterStats {
    totalRequests: number;
    queuedRequests: number;
    currentQueueSize: number;
    requestsThisMinute: number;
    tokensThisMinute: number;
    rateLimitHits: number;
}

/** A limit that is not above zero would block every request forever */
function assertPositive(name: string, value: number): void {
    if (!(value > 0)) {
        throw new RangeError(`${name} must be greater than 0, got ${value}`);
    }
}

/**
 * RateLimiter class implementing token bucket algorithm
 */
export class RateLimiter {
    private readonly requestBucket: TokenBucket;
    private readonly tokenBucket: TokenBucket;
    private readonly queue: QueuedRequest<any>[] = [];
    private readonly config: Required<RateLimiterConfig>;
    private readonly logger: Logger;
    private processing = false;
    /** Ends the wait for the request at the head of the queue */
    private wake = () => {};
    private stats: RateLimiterStats = {
        totalRequests: 0,
        queuedRequests: 0,
        currentQueueSize: 0,
        requestsThisMinute: 0,
        tokensThisMinute: 0,
        rateLimitHits: 0,
    };
    private minuteStartTime: number = Date.now();

    constructor(config: RateLimiterConfig = {}, logger?: Logger) {
        this.config = {
            requestsPerMinute: config.requestsPerMinute ?? 60,
            tokensPerMinute: config.tokensPerMinute ?? 100_000,
            maxQueueSize: config.maxQueueSize ?? 100,
            throwOnLimit: config.throwOnLimit ?? false,
        };
        assertPositive('requestsPerMinute', this.config.requestsPerMinute);
        assertPositive('tokensPerMinute', this.config.tokensPerMinute);

        this.logger = logger ?? new Logger('RateLimiter');

        // Initialize request bucket (RPM)
        this.requestBucket = {
            tokens: this.config.requestsPerMinute,
            maxTokens: this.config.requestsPerMinute,
            refillRate: this.config.requestsPerMinute / 60_000, // per ms
            lastRefill: Date.now(),
        };

        // Initialize token bucket (TPM)
        this.tokenBucket = {
            tokens: this.config.tokensPerMinute,
            maxTokens: this.config.tokensPerMinute,
            refillRate: this.config.tokensPerMinute / 60_000, // per ms
            lastRefill: Date.now(),
        };

        this.logger.info(
            `RateLimiter initialized: ${this.config.requestsPerMinute} RPM, ${this.config.tokensPerMinute} TPM`,
        );
    }

    /**
     * Refill a token bucket based on elapsed time
     */
    private refillBucket(bucket: TokenBucket): void {
        const now = Date.now();
        const elapsed = now - bucket.lastRefill;
        const refillAmount = elapsed * bucket.refillRate;

        bucket.tokens = Math.min(
            bucket.maxTokens,
            bucket.tokens + refillAmount,
        );
        bucket.lastRefill = now;
    }

    /**
     * Check if we can make a request with estimated tokens
     */
    private canProceed(estimatedTokens: number): boolean {
        this.refillBucket(this.requestBucket);
        this.refillBucket(this.tokenBucket);

        return (
            this.requestBucket.tokens >= 1 &&
            this.tokenBucket.tokens >= estimatedTokens
        );
    }

    /**
     * Consume tokens from buckets
     */
    private consume(estimatedTokens: number): void {
        this.requestBucket.tokens -= 1;
        this.tokenBucket.tokens -= estimatedTokens;
    }

    /**
     * Calculate wait time until we can proceed
     */
    private getWaitTime(estimatedTokens: number): number {
        this.refillBucket(this.requestBucket);
        this.refillBucket(this.tokenBucket);

        const requestWait =
            this.requestBucket.tokens < 1
                ? (1 - this.requestBucket.tokens) /
                  this.requestBucket.refillRate
                : 0;

        const tokenWait =
            this.tokenBucket.tokens < estimatedTokens
                ? (estimatedTokens - this.tokenBucket.tokens) /
                  this.tokenBucket.refillRate
                : 0;

        return Math.max(requestWait, tokenWait);
    }

    /**
     * Update minute-based stats
     */
    private updateMinuteStats(tokens: number): void {
        const now = Date.now();
        if (now - this.minuteStartTime > 60_000) {
            this.stats.requestsThisMinute = 0;
            this.stats.tokensThisMinute = 0;
            this.minuteStartTime = now;
        }
        this.stats.requestsThisMinute++;
        this.stats.tokensThisMinute += tokens;
    }

    /**
     * Process the queue
     */
    private async processQueue(): Promise<void> {
        if (this.processing || this.queue.length === 0) {
            return;
        }

        this.processing = true;

        for (let request = this.queue[0]; request; request = this.queue[0]) {
            if (this.canProceed(request.estimatedTokens)) {
                this.queue.shift();
                this.stats.currentQueueSize = this.queue.length;
                this.consume(request.estimatedTokens);
                this.updateMinuteStats(request.estimatedTokens);
                this.stats.totalRequests++;

                // Start it without waiting: the buckets limit how often
                // requests start, not how many are in flight.
                request.execute().then(request.resolve, request.reject);
            } else {
                const waitTime = this.getWaitTime(request.estimatedTokens);
                this.logger.debug(
                    `Rate limited, waiting ${Math.ceil(waitTime)}ms`,
                );
                this.stats.rateLimitHits++;
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, Math.ceil(waitTime));
                    this.wake = () => {
                        clearTimeout(timer);
                        resolve();
                    };
                });
            }
        }

        this.processing = false;
    }

    /**
     * Execute a function with rate limiting
     * @param fn - Function to execute
     * @param requestedTokens - Estimated tokens for this request
     * @param signal - Takes the request out of the queue when it aborts.
     * Requests that have started need to handle the signal themselves.
     */
    async execute<T>(
        fn: () => Promise<T>,
        requestedTokens: number = 1000,
        signal?: AbortSignal,
    ): Promise<T> {
        signal?.throwIfAborted();

        // The bucket never holds more than one minute's budget, so a larger
        // request can only ever run against a full bucket.
        const estimatedTokens = Math.min(
            requestedTokens,
            this.tokenBucket.maxTokens,
        );

        // Check if we can proceed immediately
        if (this.canProceed(estimatedTokens) && this.queue.length === 0) {
            this.consume(estimatedTokens);
            this.updateMinuteStats(estimatedTokens);
            this.stats.totalRequests++;
            return fn();
        }

        // Check queue size
        if (this.queue.length >= this.config.maxQueueSize) {
            if (this.config.throwOnLimit) {
                throw new Error(
                    `Rate limiter queue full (${this.config.maxQueueSize} requests)`,
                );
            }
            this.logger.warn(
                `Queue is over its configured size (${this.config.maxQueueSize})`,
            );
        }

        // Queue the request
        return new Promise<T>((resolve, reject) => {
            const request: QueuedRequest<T> = {
                execute: () => {
                    signal?.removeEventListener('abort', leaveQueue);
                    return fn();
                },
                resolve,
                reject,
                estimatedTokens,
                timestamp: Date.now(),
            };
            const leaveQueue = () => {
                this.removeFromQueue(request);
                reject(signal?.reason);
            };
            signal?.addEventListener('abort', leaveQueue, { once: true });
            this.queue.push(request);
            this.stats.queuedRequests++;
            this.stats.currentQueueSize = this.queue.length;
            this.logger.debug(
                `Request queued, queue size: ${this.queue.length}`,
            );

            // Start processing if not already
            this.processQueue();
        });
    }

    private removeFromQueue(request: QueuedRequest<any>): void {
        const index = this.queue.indexOf(request);
        if (index === -1) return;

        this.queue.splice(index, 1);
        this.stats.currentQueueSize = this.queue.length;
        // The queue may be waiting for this request's turn
        if (index === 0) this.wake();
    }

    /**
     * Get current statistics
     */
    getStats(): RateLimiterStats {
        return { ...this.stats };
    }

    /**
     * Get current bucket states
     */
    getBucketStates(): { requests: number; tokens: number } {
        this.refillBucket(this.requestBucket);
        this.refillBucket(this.tokenBucket);
        return {
            requests: Math.floor(this.requestBucket.tokens),
            tokens: Math.floor(this.tokenBucket.tokens),
        };
    }

    /**
     * Reset the rate limiter
     */
    reset(): void {
        this.requestBucket.tokens = this.requestBucket.maxTokens;
        this.tokenBucket.tokens = this.tokenBucket.maxTokens;
        this.requestBucket.lastRefill = Date.now();
        this.tokenBucket.lastRefill = Date.now();
        this.stats = {
            totalRequests: 0,
            queuedRequests: 0,
            currentQueueSize: 0,
            requestsThisMinute: 0,
            tokensThisMinute: 0,
            rateLimitHits: 0,
        };
        this.logger.info('RateLimiter reset');
    }
}

/**
 * Estimate tokens for a request based on input
 * Uses rough approximation: ~4 characters per token
 */
export function estimateTokens(input: string | object): number {
    const text = typeof input === 'string' ? input : JSON.stringify(input);
    return Math.ceil(text.length / 4);
}

// Re-exported here to preserve the original import surface of this module.
export { type RateLimitedClient, withRateLimit } from './withRateLimit';

export default RateLimiter;
