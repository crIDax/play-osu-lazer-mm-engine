import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DiagnosticSink } from '../../diagnostics';
import { type HubConnection, createHubSession } from '../hub-session';
import { StartNotSentError } from '../transport';

const DEADLINE_MS = 30_000;

const deferred = () => {
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>((done) => {
        resolve = done;
    });
    return { promise, resolve };
};

const observe = (promise: Promise<unknown>) => {
    const outcome: { settled: boolean; value?: unknown; error?: unknown } = {
        settled: false
    };
    void promise.then(
        (value) => {
            outcome.value = value;
            outcome.settled = true;
        },
        (error: unknown) => {
            outcome.error = error;
            outcome.settled = true;
        }
    );
    return outcome;
};

const freshReply = async () => 'fresh reply';

class FakeHub implements HubConnection {
    state = 'Disconnected';
    handlers = new Map<string, (payload: unknown) => void>();
    reconnecting?: (error?: Error) => void;
    reconnected?: () => void;
    closed?: (error?: Error) => void;
    start = vi.fn(async () => {
        this.state = 'Connected';
    });
    stop = vi.fn(async () => {
        this.state = 'Disconnected';
        this.closed?.();
    });
    invoke = vi.fn<HubConnection['invoke']>(freshReply);
    on(name: string, callback: (payload: unknown) => void) {
        this.handlers.set(name, callback);
    }
    off(name: string) {
        this.handlers.delete(name);
    }
    onreconnecting(callback: (error?: Error) => void) {
        this.reconnecting = callback;
    }
    onreconnected(callback: () => void) {
        this.reconnected = callback;
    }
    onclose(callback: (error?: Error) => void) {
        this.closed = callback;
    }
}

const fixture = () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const first = new FakeHub();
    const replacement = new FakeHub();
    const log = vi.fn();
    const diagnostic = vi.fn<DiagnosticSink>();
    const hubFactory = vi
        .fn()
        .mockReturnValueOnce(first)
        .mockReturnValue(replacement);
    const session = createHubSession({
        auth: { token: vi.fn(async () => 'synthetic token') },
        clock: () => new Date(),
        hubFactory,
        log,
        diagnostic
    });
    return { session, first, replacement, log, diagnostic };
};

afterEach(() => vi.useRealTimers());

describe('referee hub command liveness', () => {
    it('rechecks the connection after preparing an asynchronous invite fence', async () => {
        const { session, first } = fixture();
        const pending = deferred();
        const prepare = vi.fn(async () => {
            await pending.promise;
        });
        const dispatch = vi.fn();
        await session.connect();
        const result = observe(
            session.invokeGuarded(
                {
                    method: 'InvitePlayer',
                    arguments_: [42, 11],
                    prepare
                },
                dispatch
            )
        );
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(prepare).toHaveBeenCalledOnce();
            expect(first.invoke).not.toHaveBeenCalled();
            first.state = 'Reconnecting';
            first.reconnecting?.();
            first.state = 'Connected';
            first.reconnected?.();
            pending.resolve(null);
            await vi.advanceTimersByTimeAsync(0);
            expect(result.error).toBeInstanceOf(Error);
            expect(dispatch).not.toHaveBeenCalled();
            expect(first.invoke).not.toHaveBeenCalled();
        } finally {
            pending.resolve(null);
            await session.disconnect();
        }
    });

    it('reports safe lifecycle diagnostics and fences callbacks after intentional stop', async () => {
        const { session, first, diagnostic } = fixture();
        const secret = 'hub-diagnostic-secret-canary';
        const error = Object.assign(
            new Error(`https://osu.ppy.sh/oauth/token?access_token=${secret}`),
            { name: secret, stack: secret, statusCode: 401 }
        );
        await session.connect();
        expect(diagnostic.mock.calls.map(([event]) => event.event)).toEqual([
            'lazer.hub.start.requested',
            'lazer.hub.start.succeeded'
        ]);
        first.state = 'Reconnecting';
        first.reconnecting?.(error);
        expect(diagnostic).toHaveBeenLastCalledWith({
            event: 'lazer.hub.reconnecting',
            sessionId: 1,
            generation: 2,
            hubState: 'Reconnecting',
            hubConnected: false,
            intentional: false,
            errorType: 'http',
            errorName: 'unknown',
            httpStatus: 401
        });
        first.state = 'Connected';
        first.reconnected?.();
        expect(diagnostic).toHaveBeenLastCalledWith({
            event: 'lazer.hub.reconnected',
            sessionId: 1,
            generation: 3,
            hubState: 'Connected',
            hubConnected: true
        });
        first.state = 'Disconnected';
        first.closed?.(error);
        expect(diagnostic).toHaveBeenLastCalledWith(
            expect.objectContaining({
                event: 'lazer.hub.closed',
                sessionId: 1,
                generation: 4,
                intentional: false,
                httpStatus: 401
            })
        );
        await session.disconnect();
        expect(diagnostic).toHaveBeenLastCalledWith(
            expect.objectContaining({
                event: 'lazer.hub.stop.requested',
                sessionId: 1,
                generation: 4,
                intentional: true
            })
        );
        const count = diagnostic.mock.calls.length;
        const generation = session.generation;
        first.reconnecting?.(error);
        first.reconnected?.();
        first.closed?.(error);
        expect(diagnostic).toHaveBeenCalledTimes(count);
        expect(session.generation).toBe(generation);
        const output = JSON.stringify(diagnostic.mock.calls);
        expect(output).not.toContain(secret);
        expect(output).not.toContain('osu.ppy.sh');
    });

    it('reports a failed hub start without replacing its rejection', async () => {
        const { session, first, diagnostic } = fixture();
        const error = Object.assign(new Error('token-secret'), {
            statusCode: 403
        });
        first.start.mockRejectedValueOnce(error);
        try {
            await expect(session.connect()).rejects.toBe(error);
            expect(diagnostic.mock.calls.map(([event]) => event.event)).toEqual(
                ['lazer.hub.start.requested', 'lazer.hub.start.failed']
            );
            expect(diagnostic).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    sessionId: 1,
                    generation: 1,
                    errorType: 'http',
                    httpStatus: 403,
                    durationMs: expect.any(Number)
                })
            );
            expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(
                'token-secret'
            );
        } finally {
            await session.disconnect();
        }
    });

    it('reports CloseRoom dispatch, acknowledgement and rejection without logging arguments', async () => {
        const { session, first, diagnostic } = fixture();
        await session.connect();
        try {
            await expect(session.invoke('CloseRoom', 42)).resolves.toBe(
                'fresh reply'
            );
            expect(
                diagnostic.mock.calls.slice(-2).map(([event]) => event)
            ).toEqual([
                expect.objectContaining({
                    event: 'lazer.room.close.requested',
                    roomId: 42
                }),
                expect.objectContaining({
                    event: 'lazer.room.close.acknowledged',
                    roomId: 42
                })
            ]);
            const error = Object.assign(new Error('close-secret'), {
                statusCode: 503
            });
            first.invoke.mockRejectedValueOnce(error);
            const rejected = expect(
                session.invoke('CloseRoom', 42, { secret: 'payload-secret' })
            ).rejects.toBe(error);
            await vi.advanceTimersByTimeAsync(1000);
            await rejected;
            expect(diagnostic).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    event: 'lazer.room.close.failed',
                    roomId: 42,
                    httpStatus: 503,
                    errorType: 'http'
                })
            );
            expect(session.connected).toBe(true);
            expect(first.invoke).toHaveBeenCalledTimes(2);
            const output = JSON.stringify(diagnostic.mock.calls);
            expect(output).not.toContain('close-secret');
            expect(output).not.toContain('payload-secret');
        } finally {
            await session.disconnect();
        }
    });

    it('retires a hung native start and fences its late connection after a fresh session starts', async () => {
        const { session, first, replacement, diagnostic } = fixture();
        const pending = deferred();
        first.start.mockImplementationOnce(async () => {
            first.state = 'Connecting';
            await pending.promise;
            first.state = 'Connected';
        });
        const starting = observe(session.connect());
        await vi.advanceTimersByTimeAsync(1);
        const oldCallback = first.handlers.get('UserStatusChanged')!;
        const received = vi.fn();
        session.subscribe(received);
        try {
            await vi.advanceTimersByTimeAsync(DEADLINE_MS);
            expect(starting.settled).toBe(true);
            expect(starting.error).toBeInstanceOf(Error);
            expect(session.connected).toBe(false);
            expect(first.stop).toHaveBeenCalledOnce();
            expect(diagnostic).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    event: 'lazer.hub.retired',
                    stage: 'start',
                    errorType: 'timeout',
                    intentional: true
                })
            );

            await vi.advanceTimersByTimeAsync(DEADLINE_MS);
            await session.maintain();
            expect(session.connected).toBe(true);
            await expect(session.invoke('ListRooms')).resolves.toBe(
                'fresh reply'
            );
            expect(replacement.invoke).toHaveBeenCalledWith('ListRooms');
            const freshGeneration = session.generation;
            const diagnosticCount = diagnostic.mock.calls.length;
            pending.resolve(null);
            await vi.advanceTimersByTimeAsync(1);
            oldCallback({ room_id: 42, user_id: 11, status: 'playing' });
            first.reconnecting?.(new Error('obsolete-secret'));
            first.reconnected?.();
            first.closed?.(new Error('obsolete-secret'));
            expect(received).not.toHaveBeenCalled();
            expect(diagnostic).toHaveBeenCalledTimes(diagnosticCount);
            expect(session.generation).toBe(freshGeneration);
            expect(first.stop).toHaveBeenCalledTimes(2);
            expect(first.state).toBe('Disconnected');
        } finally {
            pending.resolve(null);
            await session.disconnect();
        }
    });

    it('settles a connecting caller on shutdown even when native start and stop never finish', async () => {
        const { session, first } = fixture();
        const pending = deferred();
        const stopping = deferred();
        first.start.mockImplementationOnce(async () => {
            first.state = 'Connecting';
            await pending.promise;
            first.state = 'Connected';
        });
        first.stop.mockImplementationOnce(async () => {
            await stopping.promise;
        });
        const connecting = observe(session.connect());
        await vi.advanceTimersByTimeAsync(1);
        const closing = session.disconnect();
        const closed = observe(closing);
        try {
            await vi.advanceTimersByTimeAsync(6000);
            expect(closed.settled).toBe(true);
            expect(closed.error).toBeUndefined();
            expect(connecting.settled).toBe(true);
            expect(connecting.error).toBeInstanceOf(DOMException);
            expect((connecting.error as DOMException).name).toBe('AbortError');
        } finally {
            pending.resolve(null);
            stopping.resolve(null);
            await closing;
        }
    });

    it('retires a hung RPC despite ongoing room traffic and rejects its old queue before reconnecting', async () => {
        const { session, first, replacement, diagnostic } = fixture();
        const pending = deferred();
        first.invoke.mockImplementationOnce(() => pending.promise);
        await session.connect();
        const oldGeneration = session.generation;
        const callback = first.handlers.get('UserStatusChanged')!;
        const received = vi.fn();
        session.subscribe(received);
        const command = observe(session.invoke('InvitePlayer', 42, 11));
        const queued = observe(session.invoke('MoveUser', 42, { slot: 1 }));
        try {
            for (let pulse = 0; pulse < 2; pulse++) {
                await vi.advanceTimersByTimeAsync(10_000);
                callback({ room_id: 42, user_id: 11, status: 'ready' });
                expect(session.connected).toBe(true);
                expect(command.settled).toBe(false);
            }
            await vi.advanceTimersByTimeAsync(10_001);
            expect(command.settled).toBe(true);
            expect(command.error).toBeInstanceOf(Error);
            expect(queued.settled).toBe(true);
            expect(queued.error).toBeInstanceOf(Error);
            expect(session.connected).toBe(false);
            expect(session.generation).toBeGreaterThan(oldGeneration);
            expect(first.stop).toHaveBeenCalledOnce();
            expect(diagnostic).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    event: 'lazer.hub.retired',
                    stage: 'command',
                    errorType: 'timeout',
                    intentional: true
                })
            );
            received.mockClear();
            callback({ room_id: 42, user_id: 11, status: 'playing' });
            expect(received).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(DEADLINE_MS);
            await session.maintain();
            expect(session.connected).toBe(true);
            await expect(session.invoke('ListRooms')).resolves.toBe(
                'fresh reply'
            );
            expect(replacement.invoke).toHaveBeenCalledWith('ListRooms');
            expect(
                [
                    ...first.invoke.mock.calls,
                    ...replacement.invoke.mock.calls
                ].filter(([name]) => name === 'MoveUser')
            ).toEqual([]);
            const freshGeneration = session.generation;
            pending.resolve('late old reply');
            await vi.advanceTimersByTimeAsync(1);
            expect(command.error).toBeInstanceOf(Error);
            expect(session.generation).toBe(freshGeneration);
        } finally {
            pending.resolve(null);
            await session.disconnect();
        }
    });

    it('bounds shutdown even if both the dispatched RPC and the native stop never finish', async () => {
        const { session, first, log } = fixture();
        const pending = deferred();
        const stopping = deferred();
        first.invoke.mockImplementationOnce(() => pending.promise);
        first.stop.mockImplementationOnce(async () => {
            await stopping.promise;
        });
        await session.connect();
        const command = observe(session.invoke('InvitePlayer', 42, 11));
        await vi.advanceTimersByTimeAsync(1);
        const closing = session.disconnect();
        const stopped = observe(closing);
        try {
            await vi.advanceTimersByTimeAsync(2 * DEADLINE_MS);
            expect(command.settled).toBe(true);
            expect(command.error).toBeInstanceOf(Error);
            expect(first.stop).toHaveBeenCalledOnce();
            expect(stopped.settled).toBe(true);
            expect(stopped.error).toBeUndefined();
            expect(session.connected).toBe(false);
            expect(log).toHaveBeenCalledWith(
                'Could not stop the referee connection cleanly.',
                { errorType: 'timeout', errorName: 'Error' }
            );
        } finally {
            pending.resolve(null);
            stopping.resolve(null);
            await closing;
        }
    });

    it.each(['MoveUser', 'CloseRoom'] as const)(
        'does not dispatch a paced %s after its connection generation changed',
        async (method) => {
            const { session, first, diagnostic } = fixture();
            await session.connect();
            await session.invoke('ListRooms');
            const queued = observe(session.invoke(method, 42, { slot: 1 }));
            try {
                await vi.advanceTimersByTimeAsync(1);
                first.state = 'Reconnecting';
                first.reconnecting?.();
                first.state = 'Connected';
                first.reconnected?.();
                await vi.advanceTimersByTimeAsync(1000);
                expect(queued.settled).toBe(true);
                expect(queued.error).toBeInstanceOf(Error);
                expect(first.invoke.mock.calls.map(([name]) => name)).toEqual([
                    'ListRooms'
                ]);
                expect(
                    diagnostic.mock.calls.filter(
                        ([event]) =>
                            event.event === 'lazer.room.close.requested'
                    )
                ).toEqual([]);
            } finally {
                await session.disconnect();
            }
        }
    );

    it('preserves a proven no-send but treats a dispatched StartMatch timeout as uncertain', async () => {
        const { session, first } = fixture();
        const pending = deferred();
        await session.connect();
        const command = { method: 'StartMatch', arguments_: [42] };
        await expect(
            session.invokeGuarded(command, () => {
                throw new StartNotSentError();
            })
        ).rejects.toBeInstanceOf(StartNotSentError);
        expect(first.invoke).not.toHaveBeenCalled();
        expect(session.connected).toBe(true);
        first.invoke.mockImplementationOnce(() => pending.promise);
        const dispatched = observe(session.invokeGuarded(command, () => {}));
        try {
            await vi.advanceTimersByTimeAsync(DEADLINE_MS + 1);
            expect(first.invoke).toHaveBeenCalledOnce();
            expect(dispatched.settled).toBe(true);
            expect(dispatched.error).toBeInstanceOf(Error);
            expect(dispatched.error).not.toBeInstanceOf(StartNotSentError);
        } finally {
            pending.resolve(null);
            await session.disconnect();
        }
    });

    it('starts each deadline at dispatch instead of spending it waiting behind another room', async () => {
        const { session, first } = fixture();
        const one = deferred();
        const two = deferred();
        first.invoke
            .mockImplementationOnce(() => one.promise)
            .mockImplementationOnce(() => two.promise);
        await session.connect();
        const firstResult = observe(session.invoke('InvitePlayer', 42, 11));
        const secondResult = observe(session.invoke('InvitePlayer', 43, 12));
        try {
            await vi.advanceTimersByTimeAsync(20_000);
            one.resolve('first reply');
            await vi.advanceTimersByTimeAsync(1);
            expect(firstResult.value).toBe('first reply');
            expect(first.invoke).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(25_000);
            expect(secondResult.settled).toBe(false);
            two.resolve('second reply');
            await vi.advanceTimersByTimeAsync(1);
            expect(secondResult.value).toBe('second reply');
            expect(session.connected).toBe(true);
        } finally {
            one.resolve(null);
            two.resolve(null);
            await session.disconnect();
        }
    });

    it('recovers from a transient hubFactory rejection and emits reconnected on maintain after close', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        const first = new FakeHub();
        const hubFactory = vi
            .fn()
            .mockRejectedValueOnce(new Error('transient import failure'))
            .mockResolvedValue(first);
        const session = createHubSession({
            auth: { token: vi.fn(async () => 'token') },
            clock: () => new Date(),
            hubFactory,
            log: vi.fn()
        });
        const events: string[] = [];
        session.subscribe((name) => events.push(name));
        try {
            await expect(session.connect()).rejects.toThrow(
                'transient import failure'
            );
            await expect(session.connect()).resolves.toBe(true);
            expect(events).toEqual([]);

            first.state = 'Disconnected';
            first.closed?.(new Error('dropped'));
            await vi.advanceTimersByTimeAsync(31_000);
            await expect(session.maintain()).resolves.toBe(true);
            expect(events).toEqual(['reconnected']);
        } finally {
            await session.disconnect();
        }
    });

    it('reconnects an active hub session onto a fresh connection after token replacement', async () => {
        const { session, first, replacement } = fixture();
        const events: string[] = [];
        session.subscribe((name) => events.push(name));
        try {
            await expect(session.connect()).resolves.toBe(true);
            expect(first.start).toHaveBeenCalledOnce();
            const generationBefore = session.generation;

            await expect(session.reconnect()).resolves.toBe(true);
            expect(first.stop).toHaveBeenCalledOnce();
            expect(replacement.start).toHaveBeenCalledOnce();
            expect(session.generation).toBeGreaterThan(generationBefore);
            expect(events).toEqual(['reconnected']);
        } finally {
            await session.disconnect();
        }
    });
});
