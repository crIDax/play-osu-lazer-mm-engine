import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RetryableOsuApiError } from '../../osu';
import {
    OSU_MESSAGE_LIMIT,
    OSU_MESSAGE_WINDOW_MS,
    OutboundMessageSkippedError,
    createOsuMessageLimiter
} from '../outbound-message-limiter';

describe('createOsuMessageLimiter', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-07T12:00:00.000Z'));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('enforces at most 10 outbound messages per sliding 5-second window across rooms and PMs', async () => {
        const limiter = createOsuMessageLimiter({
            clock: () => new Date()
        });
        const dispatchedAt: number[] = [];

        const promises = Array.from({ length: 14 }, (_, index) =>
            limiter.enqueue(
                async () => {
                    dispatchedAt.push(Date.now());
                    return index;
                },
                {
                    senderOsuId: 900,
                    priority: index % 2 === 0 ? 'status' : 'pm'
                }
            )
        );

        await vi.advanceTimersByTimeAsync(0);
        expect(dispatchedAt).toHaveLength(OSU_MESSAGE_LIMIT);
        expect(limiter.hasImmediateSlot(900)).toBe(false);
        expect(limiter.metrics().queued).toBe(4);

        await vi.advanceTimersByTimeAsync(OSU_MESSAGE_WINDOW_MS - 1);
        expect(dispatchedAt).toHaveLength(OSU_MESSAGE_LIMIT);

        await vi.advanceTimersByTimeAsync(1);
        await Promise.all(promises);

        expect(dispatchedAt).toHaveLength(14);
        // Sliding window invariant: no 5s interval contains more than 10 dispatches
        for (let index = 0; index < dispatchedAt.length; index += 1) {
            const windowEnd = dispatchedAt[index]! + OSU_MESSAGE_WINDOW_MS;
            const inWindow = dispatchedAt.filter(
                (ts) => ts >= dispatchedAt[index]! && ts < windowEnd
            );
            expect(inWindow.length).toBeLessThanOrEqual(OSU_MESSAGE_LIMIT);
        }
        expect(limiter.metrics()).toMatchObject({
            sent: 14,
            delayed: 4,
            skipped: 0,
            rateLimited429: 0,
            queued: 0
        });
    });

    it('prioritizes pick/ban prompts ahead of status, reminders, and private messages', async () => {
        const limiter = createOsuMessageLimiter({
            clock: () => new Date(),
            maxMessages: 2,
            windowMs: 5000
        });
        const order: string[] = [];

        // Fill the 2-message window
        const initial = [
            limiter.enqueue(
                async () => {
                    order.push('init-1');
                },
                { senderOsuId: 900, priority: 'status' }
            ),
            limiter.enqueue(
                async () => {
                    order.push('init-2');
                },
                { senderOsuId: 900, priority: 'status' }
            )
        ];
        await vi.advanceTimersByTimeAsync(0);
        expect(order).toEqual(['init-1', 'init-2']);

        // Enqueue mixed priorities while window is saturated
        const queued = [
            limiter.enqueue(
                async () => {
                    order.push('pm-match-found');
                },
                { senderOsuId: 900, priority: 'pm' }
            ),
            limiter.enqueue(
                async () => {
                    order.push('reminder-30s');
                },
                { senderOsuId: 900, priority: 'reminder' }
            ),
            limiter.enqueue(
                async () => {
                    order.push('pm-invite-reply');
                },
                { senderOsuId: 900, priority: 'pm' }
            ),
            limiter.enqueue(
                async () => {
                    order.push('prompt-ban-1');
                },
                { senderOsuId: 900, priority: 'prompt' }
            ),
            limiter.enqueue(
                async () => {
                    order.push('prompt-pick-2');
                },
                { senderOsuId: 900, priority: 'prompt' }
            )
        ];

        // Next window (2 slots): both prompts go first
        await vi.advanceTimersByTimeAsync(5000);
        expect(order).toEqual([
            'init-1',
            'init-2',
            'prompt-ban-1',
            'prompt-pick-2'
        ]);

        // Next window (2 slots): reminder then first PM
        await vi.advanceTimersByTimeAsync(5000);
        expect(order).toEqual([
            'init-1',
            'init-2',
            'prompt-ban-1',
            'prompt-pick-2',
            'reminder-30s',
            'pm-match-found'
        ]);

        // Final window: second PM
        await vi.advanceTimersByTimeAsync(5000);
        await Promise.all([...initial, ...queued]);
        expect(order.at(-1)).toBe('pm-invite-reply');
    });

    it('drops stale messages before sending without consuming a rate-limit slot', async () => {
        const limiter = createOsuMessageLimiter({
            clock: () => new Date(),
            maxMessages: 1,
            windowMs: 5000
        });
        const send = vi.fn(async (tag: string) => tag);

        const first = limiter.enqueue(() => send('first'), {
            senderOsuId: 900,
            priority: 'prompt'
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(await first).toBe('first');

        let staleFresh = true;
        const staleReminder = limiter.enqueue(() => send('stale-reminder'), {
            senderOsuId: 900,
            priority: 'reminder',
            isFresh: () => staleFresh
        });
        const freshPm = limiter.enqueue(() => send('fresh-pm'), {
            senderOsuId: 900,
            priority: 'pm',
            isFresh: () => true
        });

        // Turn advances while reminder is waiting
        staleFresh = false;
        const skippedResult = expect(staleReminder).rejects.toBeInstanceOf(
            OutboundMessageSkippedError
        );
        await vi.advanceTimersByTimeAsync(5000);
        await skippedResult;
        expect(await freshPm).toBe('fresh-pm');

        // Stale reminder never called send and did not block freshPm from taking the slot
        expect(send).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenNthCalledWith(2, 'fresh-pm');
        expect(limiter.metrics()).toMatchObject({
            sent: 2,
            skipped: 1
        });
    });

    it('records 429 backoff without blindly retrying failed or unknown-outcome requests', async () => {
        const onRateLimited = vi.fn();
        const limiter = createOsuMessageLimiter({
            clock: () => new Date(),
            maxMessages: 10,
            windowMs: 5000,
            onRateLimited
        });

        const firstRun = vi.fn(async () => {
            throw new RetryableOsuApiError('osu! API HTTP 429 (/chat/new)', {
                statusCode: 429,
                retryAfterMs: 3000
            });
        });
        const secondRun = vi.fn(async () => 'ok');

        const first = limiter.enqueue(firstRun, {
            senderOsuId: 900,
            priority: 'pm'
        });
        await expect(first).rejects.toThrow('HTTP 429');
        expect(firstRun).toHaveBeenCalledTimes(1);
        expect(onRateLimited).toHaveBeenCalledTimes(1);
        expect(limiter.metrics().rateLimited429).toBe(1);

        // Next message respects 3000ms Retry-After backoff
        const second = limiter.enqueue(secondRun, {
            senderOsuId: 900,
            priority: 'prompt'
        });
        await vi.advanceTimersByTimeAsync(2999);
        expect(secondRun).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(await second).toBe('ok');
        expect(secondRun).toHaveBeenCalledTimes(1);
    });

    it('isolates sliding windows per sending osu! ID', async () => {
        const limiter = createOsuMessageLimiter({
            clock: () => new Date(),
            maxMessages: 1,
            windowMs: 5000
        });
        const sent: string[] = [];

        const p1 = limiter.enqueue(
            async () => {
                sent.push('sender-1');
            },
            { senderOsuId: 100 }
        );
        const p2 = limiter.enqueue(
            async () => {
                sent.push('sender-2');
            },
            { senderOsuId: 200 }
        );
        await vi.advanceTimersByTimeAsync(0);
        await Promise.all([p1, p2]);
        expect(sent).toEqual(['sender-1', 'sender-2']);
    });

    it('aborts an item if stop() is called while its async isFresh check is pending', async () => {
        const limiter = createOsuMessageLimiter({
            clock: () => new Date(),
            maxMessages: 1,
            windowMs: 5000
        });
        await limiter.enqueue(async () => 'first', { senderOsuId: 900 });

        let resolveFresh!: (fresh: boolean) => void;
        const send = vi.fn(async () => 'sent');
        const promise = limiter.enqueue(send, {
            senderOsuId: 900,
            isFresh: () =>
                new Promise<boolean>((resolve) => {
                    resolveFresh = resolve;
                })
        });

        await vi.advanceTimersByTimeAsync(5000);
        limiter.stop();
        resolveFresh(true);

        await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
        expect(send).not.toHaveBeenCalled();
    });
});
