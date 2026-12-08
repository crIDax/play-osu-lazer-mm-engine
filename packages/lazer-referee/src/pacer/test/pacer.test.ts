import { describe, expect, it, vi } from 'vitest';

import { createPacer } from '..';

const INTERVAL_MS = 1100;

// A clock the fake sleep moves forward.
const setup = () => {
    const time = { now: 0 };
    const sleep = vi.fn(async (ms: number) => {
        time.now += ms;
    });
    const pace = createPacer({
        intervalMs: INTERVAL_MS,
        clock: () => new Date(time.now),
        sleep
    });
    const starts: number[] = [];
    const call = async () => {
        starts.push(time.now);
    };

    return { time, sleep, pace, starts, call };
};

describe('createPacer', () => {
    it('starts queued calls one interval apart', async () => {
        const { pace, starts, call } = setup();

        await Promise.all([pace(call), pace(call), pace(call)]);

        expect(starts).toEqual([0, 1100, 2200]);
    });

    it('does not wait once the interval has passed', async () => {
        const { time, sleep, pace, call } = setup();
        await pace(call);
        time.now = 2000;

        await pace(call);

        expect(sleep).not.toHaveBeenCalled();
    });

    it('waits out the rest of the interval', async () => {
        const { time, sleep, pace, call } = setup();
        await pace(call);
        time.now = 400;

        await pace(call);

        expect(sleep).toHaveBeenCalledExactlyOnceWith(700);
    });

    it('does not start calls queued behind an aborted pacing wait', async () => {
        const controller = new AbortController();
        const time = { now: 0 };
        let finishSleep!: () => void;
        const sleep = vi.fn(
            () => new Promise<void>((resolve) => (finishSleep = resolve))
        );
        const pace = createPacer({
            intervalMs: INTERVAL_MS,
            clock: () => new Date(time.now),
            sleep,
            signal: controller.signal
        });
        const call = vi.fn(async () => {});
        await pace(call);
        time.now = 400;
        const first = pace(call);
        await vi.waitFor(() => expect(sleep).toHaveBeenCalledOnce());
        const second = pace(call);

        controller.abort();
        finishSleep();

        await expect(first).rejects.toMatchObject({ name: 'AbortError' });
        await expect(second).rejects.toMatchObject({ name: 'AbortError' });
        expect(call).toHaveBeenCalledOnce();
    });

    it('hands a failure to its caller and keeps going', async () => {
        const { pace, starts, call } = setup();

        const failed = pace(async () => {
            throw new Error('boom');
        });
        const next = pace(call);

        await expect(failed).rejects.toThrow('boom');
        await next;
        expect(starts).toEqual([1100]);
    });
});
