import {
    type DiagnosticFailure,
    type DiagnosticSink,
    type RuntimeDiagnostic,
    diagnosticDuration,
    diagnosticError,
    diagnosticHubState,
    emitDiagnostic
} from '../diagnostics';
import type { OsuAuth } from '../osu';

const ENDPOINT = 'https://spectator.ppy.sh/referee';
const RETRY_IMMEDIATE_MS = 0;
const RETRY_TWO_SECONDS_MS = 2000;
const RETRY_TEN_SECONDS_MS = 10_000;
const RETRY_THIRTY_SECONDS_MS = 30_000;
const RETRY_DELAYS = [
    RETRY_IMMEDIATE_MS,
    RETRY_TWO_SECONDS_MS,
    RETRY_TEN_SECONDS_MS,
    RETRY_THIRTY_SECONDS_MS
] as const;
const START_RETRY_MS = 30_000;
const COMMAND_PACE_MS = 650;
const PREPARE_TIMEOUT_MS = 3000;
const COMMAND_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5000;

class HubCommandTimeoutError extends Error {}

const hubDiagnosticError = (error: unknown) =>
    diagnosticError(
        error,
        error instanceof HubCommandTimeoutError ? 'timeout' : 'unknown'
    );

const bounded = <T>(
    pending: Promise<T>,
    options: { timeout: number; message: string; signal?: AbortSignal }
): Promise<T> => {
    let timer: ReturnType<typeof setTimeout>;
    let abort: () => void;
    const deadline = new Promise<T>((_resolve, reject) => {
        abort = () =>
            reject(new DOMException('lazer command aborted', 'AbortError'));
        timer = setTimeout(
            () => reject(new HubCommandTimeoutError(options.message)),
            options.timeout
        );
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) abort();
    });
    return Promise.race([pending, deadline]).finally(() => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
    });
};

interface HubCommand {
    method: string;
    arguments_: unknown[];
    prepare?: () => Promise<void>;
}

export interface HubConnection {
    state: string;
    start(): Promise<void>;
    stop(): Promise<void>;
    invoke(method: string, ...arguments_: unknown[]): Promise<unknown>;
    on(method: string, callback: (payload: unknown) => void): void;
    off(method: string, callback?: (payload: unknown) => void): void;
    onreconnecting(callback: (error?: Error) => void): void;
    onreconnected(callback: () => void): void;
    onclose(callback: (error?: Error) => void): void;
}

export type HubFactory = (options: {
    endpoint: string;
    accessTokenFactory: () => Promise<string>;
    retryDelays: readonly number[];
}) => HubConnection | Promise<HubConnection>;

const createSignalRHub: HubFactory = async ({
    endpoint,
    accessTokenFactory,
    retryDelays
}) => {
    const { HubConnectionBuilder, LogLevel } =
        await import('@microsoft/signalr');
    return new HubConnectionBuilder()
        .withUrl(endpoint, { accessTokenFactory })
        .withAutomaticReconnect([...retryDelays])
        .configureLogging(LogLevel.None)
        .build() as unknown as HubConnection;
};

const isUnauthorizedError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return /\b401\b|unauthorized/i.test(message);
};

class HubSessionOwner {
    private connection: HubConnection | undefined;
    private connectionPending: Promise<HubConnection> | undefined;
    private connectionGeneration = 0;
    private sessionId = 0;
    private nextStartAt = 0;
    private startPending: Promise<boolean> | undefined;
    private lastToken: string | undefined;
    private refreshedToken: string | undefined;
    private stopping = false;
    private commandTail = Promise.resolve();
    private nextCommandAt = 0;
    private retiredStop = Promise.resolve();
    private readonly listeners = new Set<
        (name: string, payload: unknown) => void
    >();
    private readonly cleanups: Array<() => void> = [];
    private attached = false;
    private readonly stopController = new AbortController();

    constructor(
        private readonly options: {
            auth: Pick<OsuAuth, 'token'> &
                Partial<Pick<OsuAuth, 'forceRefresh'>>;
            clock: () => Date;
            signal?: AbortSignal;
            hubFactory?: HubFactory;
            commandPaceMs?: number;
            log: (message: string, error?: DiagnosticFailure) => void;
            diagnostic?: DiagnosticSink;
        }
    ) {
        options.signal?.addEventListener(
            'abort',
            () => {
                void this.disconnect().catch((error: unknown) => {
                    options.log(
                        'Could not disconnect the referee hub cleanly.',
                        diagnosticError(error)
                    );
                });
            },
            {
                once: true
            }
        );
    }

    get connected() {
        return this.connection?.state === 'Connected';
    }
    get generation() {
        return this.connectionGeneration;
    }

    private now() {
        return this.options.clock().getTime();
    }

    private diagnose(event: RuntimeDiagnostic) {
        emitDiagnostic(this.options.diagnostic, {
            generation: this.connectionGeneration,
            sessionId: this.sessionId,
            hubState: diagnosticHubState(this.connection?.state),
            hubConnected: this.connected,
            ...event
        });
    }

    private getConnection() {
        this.connectionPending ??= Promise.resolve(
            (this.options.hubFactory ?? createSignalRHub)({
                endpoint: ENDPOINT,
                accessTokenFactory: async () => {
                    const token = await this.options.auth.token();
                    this.lastToken = token;
                    return token;
                },
                retryDelays: RETRY_DELAYS
            })
        ).then(
            (connection) => {
                this.connection = connection;
                return connection;
            },
            (error: unknown) => {
                this.connectionPending = undefined;
                throw error;
            }
        );
        return this.connectionPending;
    }

    private attach(connection: HubConnection, sessionId: number) {
        if (this.attached) return;
        this.attached = true;
        const events = [
            'UserJoined',
            'UserLeft',
            'UserKicked',
            'UserBanned',
            'RefereeAdded',
            'RefereeRemoved',
            'RoomSettingsChanged',
            'MatchStateChanged',
            'PlaylistItemAdded',
            'PlaylistItemChanged',
            'PlaylistItemRemoved',
            'UserStatusChanged',
            'UserModsChanged',
            'CountdownStarted',
            'CountdownStopped',
            'MatchStarted',
            'MatchAborted',
            'MatchCompleted'
        ];
        for (const name of events) {
            const callback = (payload: unknown) => {
                if (!this.stopping && this.sessionId === sessionId)
                    for (const listener of this.listeners)
                        listener(name, payload);
            };
            connection.on(name, callback);
            this.cleanups.push(() => connection.off(name, callback));
        }
        connection.onreconnecting((error) => {
            if (this.sessionId === sessionId) {
                this.connectionGeneration++;
                this.diagnose({
                    event: 'lazer.hub.reconnecting',
                    intentional: false,
                    ...diagnosticError(error)
                });
            }
        });
        connection.onreconnected(() => {
            if (!this.stopping && this.sessionId === sessionId) {
                this.connectionGeneration++;
                this.diagnose({ event: 'lazer.hub.reconnected' });
                for (const listener of this.listeners)
                    listener('reconnected', {
                        type: 'reconnected',
                        generation: this.connectionGeneration
                    });
            }
        });
        connection.onclose((error) => {
            if (this.sessionId === sessionId) {
                this.connectionGeneration++;
                this.diagnose({
                    event: 'lazer.hub.closed',
                    intentional: false,
                    ...diagnosticError(error)
                });
            }
        });
    }

    private hasConnectedOnce = false;

    private notifyStartSucceeded(startedAt: number) {
        const reconnected = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.diagnose({
            event: 'lazer.hub.start.succeeded',
            durationMs: diagnosticDuration(startedAt)
        });
        if (!reconnected) return;
        for (const listener of this.listeners)
            listener('reconnected', {
                type: 'reconnected',
                generation: this.connectionGeneration
            });
    }

    private async refreshOnUnauthorized(error: unknown) {
        if (
            !isUnauthorizedError(error) ||
            this.lastToken === undefined ||
            this.refreshedToken === this.lastToken ||
            !this.options.auth.forceRefresh
        )
            return;
        const staleToken = this.lastToken;
        try {
            const refreshed = await this.options.auth.forceRefresh(staleToken);
            this.refreshedToken = staleToken;
            if (refreshed !== staleToken) this.nextStartAt = 0;
        } catch (refreshError) {
            this.options.log(
                'Could not force-refresh referee token after hub 401.',
                diagnosticError(refreshError)
            );
        }
    }

    connect = () => this.start(true);
    maintain = () => this.start(false);

    async reconnect(): Promise<boolean> {
        if (this.stopping || this.options.signal?.aborted)
            throw new DOMException('lazer stopped', 'AbortError');
        this.refreshedToken = undefined;
        const connection = this.connection;
        const pendingStart = this.startPending;
        if (connection || this.connectionPending || pendingStart) {
            this.detach();
            this.nextStartAt = 0;
            if (connection) await this.stopConnection(connection);
            if (pendingStart) await pendingStart.catch(() => {});
        } else {
            this.nextStartAt = 0;
        }
        return this.connect();
    }

    private async start(force: boolean): Promise<boolean> {
        if (
            this.stopping ||
            this.options.signal?.aborted ||
            this.connected ||
            this.connection?.state === 'Reconnecting'
        )
            return false;
        if (this.startPending) return this.startPending.then(() => false);
        if (!force && this.now() < this.nextStartAt) return false;
        this.nextStartAt = this.now() + START_RETRY_MS;
        const generation = ++this.connectionGeneration;
        const pending = (async () => {
            const connection = await this.getConnection();
            if (
                this.stopping ||
                this.options.signal?.aborted ||
                generation !== this.connectionGeneration
            )
                return false;
            if (!this.attached) this.sessionId++;
            this.attach(connection, this.sessionId);
            const sessionId = this.sessionId;
            const current = () =>
                !this.stopping &&
                !this.options.signal?.aborted &&
                this.connection === connection &&
                this.sessionId === sessionId;
            const startedAt = performance.now();
            this.diagnose({ event: 'lazer.hub.start.requested' });
            const starting = connection.start().then(
                async () => {
                    if (!current()) await this.stopConnection(connection);
                },
                (error: unknown) => {
                    if (!current())
                        this.options.log(
                            'An obsolete referee connection failed to start.',
                            diagnosticError(error)
                        );
                    throw error;
                }
            );
            try {
                await bounded(starting, {
                    timeout: COMMAND_TIMEOUT_MS,
                    message: 'Connecting to osu!lazer timed out.',
                    signal: this.stopController.signal
                });
                if (current() && this.connectionGeneration === generation)
                    this.notifyStartSucceeded(startedAt);
            } catch (error) {
                if (current())
                    this.diagnose({
                        event: 'lazer.hub.start.failed',
                        durationMs: diagnosticDuration(startedAt),
                        ...hubDiagnosticError(error)
                    });
                if (
                    error instanceof HubCommandTimeoutError &&
                    current() &&
                    this.connectionGeneration === generation
                )
                    this.retire(connection, 'start');
                await this.refreshOnUnauthorized(error);
                throw error;
            }
            return current() && this.connectionGeneration === generation;
        })();
        this.startPending = pending;
        try {
            return await pending;
        } catch (error) {
            if (this.connectionGeneration === generation)
                this.connectionGeneration++;
            throw error;
        } finally {
            if (this.startPending === pending) this.startPending = undefined;
        }
    }

    invoke = <T = unknown>(
        method: string,
        ...arguments_: unknown[]
    ): Promise<T> => this.enqueue<T>({ method, arguments_ });

    invokeGuarded = <T = unknown>(
        command: HubCommand,
        beforeInvoke: () => void
    ): Promise<T> => this.enqueue<T>(command, beforeInvoke);

    private assertCurrentSession(sessionId: number, generation: number) {
        if (
            this.stopping ||
            this.options.signal?.aborted ||
            !this.connected ||
            this.sessionId !== sessionId ||
            this.connectionGeneration !== generation
        )
            throw new Error('Нет связи с lazer.');
    }

    private enqueue<T>(
        { method, arguments_, prepare }: HubCommand,
        beforeInvoke?: () => void
    ): Promise<T> {
        const sessionId = this.sessionId;
        const generation = this.connectionGeneration;
        const result = this.commandTail.then(async () => {
            this.assertCurrentSession(sessionId, generation);
            const wait = Math.max(0, this.nextCommandAt - this.now());
            if (wait) await this.waitForPacing(wait);
            this.assertCurrentSession(sessionId, generation);
            if (prepare) {
                await bounded(prepare(), {
                    timeout: PREPARE_TIMEOUT_MS,
                    message:
                        'The osu!lazer command guard timed out before dispatch.',
                    signal: this.stopController.signal
                });
                this.assertCurrentSession(sessionId, generation);
            }
            beforeInvoke?.();
            this.nextCommandAt =
                this.now() + (this.options.commandPaceMs ?? COMMAND_PACE_MS);
            const connection = this.connection!;
            const closing = method === 'CloseRoom';
            const roomId =
                typeof arguments_[0] === 'number' &&
                Number.isSafeInteger(arguments_[0]) &&
                arguments_[0] > 0
                    ? arguments_[0]
                    : undefined;
            if (closing)
                this.diagnose({ event: 'lazer.room.close.requested', roomId });
            try {
                const answer = await bounded(
                    connection.invoke(method, ...arguments_),
                    {
                        timeout: COMMAND_TIMEOUT_MS,
                        message:
                            'The osu!lazer command timed out; its result is unconfirmed.',
                        signal: this.stopController.signal
                    }
                );
                if (closing)
                    this.diagnose({
                        event: 'lazer.room.close.acknowledged',
                        roomId,
                        sessionId,
                        generation
                    });
                return answer as T;
            } catch (error) {
                if (closing)
                    this.diagnose({
                        event: 'lazer.room.close.failed',
                        roomId,
                        sessionId,
                        generation,
                        ...hubDiagnosticError(error)
                    });
                if (
                    error instanceof HubCommandTimeoutError &&
                    this.connection === connection &&
                    this.sessionId === sessionId &&
                    this.connectionGeneration === generation
                )
                    this.retire(connection, 'command');
                throw error;
            }
        });
        this.commandTail = result.then(
            () => {},
            () => {}
        );
        return result;
    }

    private stopConnection(connection: HubConnection) {
        return bounded(
            Promise.resolve().then(() => connection.stop()),
            {
                timeout: STOP_TIMEOUT_MS,
                message: 'Stopping the osu!lazer connection timed out.'
            }
        ).catch((error: unknown) => {
            this.options.log(
                'Could not stop the referee connection cleanly.',
                hubDiagnosticError(error)
            );
        });
    }

    private detach() {
        this.sessionId++;
        this.connectionGeneration++;
        for (const cleanup of this.cleanups.splice(0)) cleanup();
        this.connection = undefined;
        this.connectionPending = undefined;
        this.attached = false;
    }

    private retire(connection: HubConnection, stage: 'start' | 'command') {
        // A timed-out mutation may have reached the server; never replay its queue.
        this.diagnose({
            event: 'lazer.hub.retired',
            stage,
            errorType: 'timeout',
            intentional: true
        });
        this.detach();
        this.nextStartAt = this.now() + START_RETRY_MS;
        this.retiredStop = this.stopConnection(connection);
    }

    private waitForPacing(wait: number) {
        return new Promise<void>((resolve, reject) => {
            const abortSignal = this.options.signal
                ? AbortSignal.any([
                      this.options.signal,
                      this.stopController.signal
                  ])
                : this.stopController.signal;
            const onAbort = () => {
                clearTimeout(timer);
                abortSignal.removeEventListener('abort', onAbort);
                reject(new DOMException('lazer command aborted', 'AbortError'));
            };
            const timer = setTimeout(() => {
                abortSignal.removeEventListener('abort', onAbort);
                resolve();
            }, wait);
            abortSignal.addEventListener('abort', onAbort, { once: true });
        });
    }

    subscribe = (listener: (name: string, payload: unknown) => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    async disconnect() {
        if (this.stopping) return;
        this.stopping = true;
        this.diagnose({ event: 'lazer.hub.stop.requested', intentional: true });
        this.stopController.abort();
        const connection = this.connection;
        this.detach();
        this.listeners.clear();
        await Promise.all([
            this.commandTail,
            this.retiredStop,
            connection ? this.stopConnection(connection) : Promise.resolve()
        ]);
    }
}

export const createHubSession = (
    options: ConstructorParameters<typeof HubSessionOwner>[0]
) => new HubSessionOwner(options);

export type HubSession = ReturnType<typeof createHubSession>;
