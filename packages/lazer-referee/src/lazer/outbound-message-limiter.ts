import { type Clock, systemClock } from '../clock';
import { RetryableOsuApiError } from '../osu';

export const OSU_MESSAGE_LIMIT = 10;
export const OSU_MESSAGE_WINDOW_MS = 5000;
const TOO_MANY_REQUESTS = 429;
const DEFAULT_SENDER_KEY = 0;

export type OutboundMessagePriority = 'prompt' | 'status' | 'reminder' | 'pm';

const PRIORITY_RANK: Readonly<Record<OutboundMessagePriority, number>> = {
    prompt: 0,
    status: 1,
    reminder: 2,
    pm: 3
};

export class OutboundMessageSkippedError extends Error {
    constructor() {
        super('Outbound osu! message skipped because it is no longer fresh.');
        this.name = 'OutboundMessageSkippedError';
    }
}

export interface OutboundMessageOptions {
    priority?: OutboundMessagePriority;
    isFresh?: () => boolean | Promise<boolean>;
    senderOsuId?: number;
}

export interface OutboundMessageMetrics {
    sent: number;
    delayed: number;
    totalDelayMs: number;
    maxDelayMs: number;
    skipped: number;
    rateLimited429: number;
    queued: number;
}

interface QueuedMessage {
    seq: number;
    priority: number;
    enqueuedAt: number;
    wasDeferred: boolean;
    isFresh?: () => boolean | Promise<boolean>;
    run: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
}

interface SenderBucket {
    timestamps: number[];
    blockedUntil: number;
    queue: QueuedMessage[];
    timer: ReturnType<typeof setTimeout> | null;
    draining: boolean;
}

export interface OsuMessageLimiterOptions {
    clock?: Clock;
    maxMessages?: number;
    windowMs?: number;
    onRateLimited?: (metrics: OutboundMessageMetrics) => void;
}

const takeHighestPriority = (
    bucket: SenderBucket
): QueuedMessage | undefined => {
    if (bucket.queue.length === 0) return undefined;
    let bestIndex = 0;
    for (let index = 1; index < bucket.queue.length; index += 1) {
        const candidate = bucket.queue[index]!;
        const best = bucket.queue[bestIndex]!;
        if (
            candidate.priority < best.priority ||
            (candidate.priority === best.priority && candidate.seq < best.seq)
        )
            bestIndex = index;
    }
    return bucket.queue.splice(bestIndex, 1)[0];
};

class OsuMessageLimiterController {
    private readonly clock: Clock;
    private readonly maxMessages: number;
    private readonly windowMs: number;
    private readonly onRateLimited?: (metrics: OutboundMessageMetrics) => void;
    private readonly buckets = new Map<number, SenderBucket>();
    private nextSequence = 1;
    private stopped = false;
    private readonly counters = {
        sent: 0,
        delayed: 0,
        totalDelayMs: 0,
        maxDelayMs: 0,
        skipped: 0,
        rateLimited429: 0
    };

    constructor(options: OsuMessageLimiterOptions) {
        this.clock = options.clock ?? systemClock;
        this.maxMessages = options.maxMessages ?? OSU_MESSAGE_LIMIT;
        this.windowMs = options.windowMs ?? OSU_MESSAGE_WINDOW_MS;
        this.onRateLimited = options.onRateLimited;
    }

    metrics = (): OutboundMessageMetrics => {
        let queued = 0;
        for (const bucket of this.buckets.values())
            queued += bucket.queue.length;
        return { ...this.counters, queued };
    };

    hasImmediateSlot = (senderOsuId = DEFAULT_SENDER_KEY): boolean => {
        const bucket = this.buckets.get(senderOsuId);
        if (!bucket) return true;
        const now = this.clock().getTime();
        return (
            bucket.queue.length === 0 &&
            this.nextAvailableAt(bucket, now) <= now
        );
    };

    enqueue = <T>(
        run: () => Promise<T>,
        options: OutboundMessageOptions = {}
    ): Promise<T> => {
        if (this.stopped)
            return Promise.reject(
                new DOMException(
                    'Outbound osu! message limiter stopped',
                    'AbortError'
                )
            );
        const senderOsuId = options.senderOsuId ?? DEFAULT_SENDER_KEY;
        const bucket = this.getBucket(senderOsuId);
        return new Promise<T>((resolve, reject) => {
            bucket.queue.push({
                seq: this.nextSequence++,
                priority: PRIORITY_RANK[options.priority ?? 'status'],
                enqueuedAt: this.clock().getTime(),
                wasDeferred: false,
                isFresh: options.isFresh,
                run,
                resolve: resolve as (value: unknown) => void,
                reject
            });
            this.drain(senderOsuId).catch(() => {});
        });
    };

    stop = () => {
        this.stopped = true;
        for (const bucket of this.buckets.values()) {
            if (bucket.timer !== null) {
                clearTimeout(bucket.timer);
                bucket.timer = null;
            }
            while (bucket.queue.length > 0) {
                const item = bucket.queue.shift()!;
                item.reject(
                    new DOMException(
                        'Outbound osu! message limiter stopped',
                        'AbortError'
                    )
                );
            }
        }
    };

    private getBucket(senderOsuId: number): SenderBucket {
        let bucket = this.buckets.get(senderOsuId);
        if (!bucket) {
            bucket = {
                timestamps: [],
                blockedUntil: 0,
                queue: [],
                timer: null,
                draining: false
            };
            this.buckets.set(senderOsuId, bucket);
        }
        return bucket;
    }

    private nextAvailableAt(bucket: SenderBucket, now: number): number {
        const cutoff = now - this.windowMs;
        while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff)
            bucket.timestamps.shift();
        const windowReady =
            bucket.timestamps.length >= this.maxMessages
                ? bucket.timestamps[0]! + this.windowMs
                : now;
        return Math.max(now, bucket.blockedUntil, windowReady);
    }

    private scheduleDrain(input: {
        senderOsuId: number;
        bucket: SenderBucket;
        delayMs: number;
    }) {
        if (this.stopped || input.bucket.timer !== null) return;
        input.bucket.timer = setTimeout(
            () => {
                input.bucket.timer = null;
                this.drain(input.senderOsuId).catch(() => {});
            },
            Math.max(1, input.delayMs)
        );
    }

    private handleDispatchError(input: {
        senderOsuId: number;
        bucket: SenderBucket;
        error: unknown;
    }) {
        const { error, bucket, senderOsuId } = input;
        if (
            !(error instanceof RetryableOsuApiError) ||
            error.statusCode !== TOO_MANY_REQUESTS
        )
            return;
        this.counters.rateLimited429 += 1;
        const backoffMs = error.retryAfterMs ?? this.windowMs;
        bucket.blockedUntil = Math.max(
            bucket.blockedUntil,
            this.clock().getTime() + Math.max(1, backoffMs)
        );
        this.onRateLimited?.(this.metrics());
        if (bucket.queue.length > 0 && bucket.timer === null) {
            const now = this.clock().getTime();
            this.scheduleDrain({
                senderOsuId,
                bucket,
                delayMs: Math.max(1, this.nextAvailableAt(bucket, now) - now)
            });
        }
    }

    private dispatch(input: {
        senderOsuId: number;
        bucket: SenderBucket;
        item: QueuedMessage;
        now: number;
    }) {
        const { senderOsuId, bucket, item, now } = input;
        bucket.timestamps.push(now);
        const delayMs = Math.max(0, now - item.enqueuedAt);
        this.counters.sent += 1;
        if (delayMs > 0) {
            this.counters.delayed += 1;
            this.counters.totalDelayMs += delayMs;
            this.counters.maxDelayMs = Math.max(
                this.counters.maxDelayMs,
                delayMs
            );
        }
        Promise.resolve()
            .then(() => item.run())
            .then(
                (result) => {
                    item.resolve(result);
                },
                (error: unknown) => {
                    this.handleDispatchError({ senderOsuId, bucket, error });
                    item.reject(error);
                }
            );
    }

    private async checkFreshness(item: QueuedMessage): Promise<boolean> {
        if (!item.isFresh) return true;
        try {
            const fresh = await item.isFresh();
            if (fresh) return true;
            this.counters.skipped += 1;
            item.reject(new OutboundMessageSkippedError());
            return false;
        } catch (error) {
            item.reject(error);
            return false;
        }
    }

    private deferUntilReady(senderOsuId: number, bucket: SenderBucket) {
        const now = this.clock().getTime();
        const readyAt = this.nextAvailableAt(bucket, now);
        if (readyAt <= now) return false;
        for (const queued of bucket.queue) queued.wasDeferred = true;
        this.scheduleDrain({ senderOsuId, bucket, delayMs: readyAt - now });
        return true;
    }

    private async drainNext(senderOsuId: number, bucket: SenderBucket) {
        if (this.deferUntilReady(senderOsuId, bucket)) return false;
        const item = takeHighestPriority(bucket);
        if (!item) return false;
        if (item.wasDeferred && !(await this.checkFreshness(item))) return true;
        if (this.stopped) {
            item.reject(
                new DOMException(
                    'Outbound osu! message limiter stopped',
                    'AbortError'
                )
            );
            return false;
        }
        const sendNow = this.clock().getTime();
        const recheckReadyAt = this.nextAvailableAt(bucket, sendNow);
        if (recheckReadyAt > sendNow) {
            item.wasDeferred = true;
            bucket.queue.push(item);
            this.scheduleDrain({
                senderOsuId,
                bucket,
                delayMs: recheckReadyAt - sendNow
            });
            return false;
        }
        this.dispatch({ senderOsuId, bucket, item, now: sendNow });
        return true;
    }

    private async drain(senderOsuId: number) {
        const bucket = this.buckets.get(senderOsuId);
        if (!bucket || bucket.draining || this.stopped) return;
        bucket.draining = true;
        try {
            while (!this.stopped && bucket.queue.length > 0) {
                if (!(await this.drainNext(senderOsuId, bucket))) return;
            }
        } finally {
            bucket.draining = false;
        }
    }
}

export const createOsuMessageLimiter = (
    options: OsuMessageLimiterOptions = {}
) => {
    const controller = new OsuMessageLimiterController(options);
    return {
        enqueue: controller.enqueue,
        hasImmediateSlot: controller.hasImmediateSlot,
        metrics: controller.metrics,
        stop: controller.stop
    };
};

export type OsuMessageLimiter = ReturnType<typeof createOsuMessageLimiter>;
