import { setTimeout as sleepFor } from 'node:timers/promises';

import type { Clock } from '../clock';

export type Pace = <T>(call: () => Promise<T>) => Promise<T>;

const sleepWithSignal = ({
    sleep,
    ms,
    signal
}: {
    sleep: (ms: number, signal?: AbortSignal) => Promise<unknown>;
    ms: number;
    signal?: AbortSignal;
}) =>
    new Promise<void>((resolve, reject) => {
        if (signal === undefined) {
            sleep(ms).then(() => resolve(), reject);
            return;
        }
        const abort = () => {
            cleanup();
            reject(new DOMException('Paced request aborted', 'AbortError'));
        };
        const cleanup = () => signal.removeEventListener('abort', abort);
        if (signal.aborted) {
            abort();
            return;
        }
        signal.addEventListener('abort', abort, { once: true });
        sleep(ms, signal).then(
            () => {
                cleanup();
                resolve();
            },
            (error: unknown) => {
                cleanup();
                reject(error);
            }
        );
    });

interface PacerOptions {
    intervalMs: number;
    clock: Clock;
    signal?: AbortSignal;
    // Injected by tests.
    sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
}

// legacy/editor-server.js pacedApi: one call at a time, each starting at
// least intervalMs after the previous start. A failure goes to its caller
// and does not stop the pacer.
export const createPacer = ({
    intervalMs,
    clock,
    signal,
    sleep = (ms, signal_) =>
        sleepFor(ms, undefined, signal_ ? { signal: signal_ } : undefined)
}: PacerOptions): Pace => {
    let lastStart = Number.NEGATIVE_INFINITY;
    let tail: Promise<unknown> = Promise.resolve();

    return <T>(call: () => Promise<T>): Promise<T> => {
        const result = tail.then(async () => {
            if (signal?.aborted)
                throw new DOMException('Paced request aborted', 'AbortError');
            const delay = lastStart + intervalMs - clock().getTime();
            if (delay > 0) await sleepWithSignal({ sleep, ms: delay, signal });
            if (signal?.aborted)
                throw new DOMException('Paced request aborted', 'AbortError');
            lastStart = clock().getTime();

            return call();
        });
        tail = Promise.allSettled([result]);

        return result;
    };
};
