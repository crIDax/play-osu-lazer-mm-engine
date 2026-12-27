import { DomainError } from '@lazer-mm/domain';

import type { OsuAuth } from './auth';

const API_URL = 'https://osu.ppy.sh/api/v2';
const API_TIMEOUT_MS = 15_000;
const UNAUTHORIZED = 401;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;
const FORBIDDEN = 403;

export class RetryableOsuApiError extends Error {
    readonly statusCode?: number;
    readonly retryAfterMs?: number;

    constructor(
        message: string,
        details?: { statusCode?: number; retryAfterMs?: number }
    ) {
        super(message);
        this.statusCode = details?.statusCode;
        this.retryAfterMs = details?.retryAfterMs;
    }
}

const parseRetryAfterMs = (header: string | null): number | undefined => {
    if (!header) return undefined;
    const trimmed = header.trim();
    if (trimmed.length === 0) return undefined;
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0)
        return Math.ceil(seconds * 1000);
    const timestamp = Date.parse(trimmed);
    if (!Number.isFinite(timestamp)) return undefined;
    return Math.max(0, timestamp - Date.now());
};

export const isRetryableOsuApiError = (error: unknown) =>
    error instanceof RetryableOsuApiError ||
    (error instanceof DOMException && error.name === 'TimeoutError');

interface ApiRequest {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: unknown;
}

interface OsuApiOptions {
    auth: Pick<OsuAuth, 'token'> & Partial<Pick<OsuAuth, 'forceRefresh'>>;
    fetch: typeof fetch;
    signal?: AbortSignal;
}

// Cancelling one REST caller must not cancel a shared token refresh for others.
const waitForPromise = (load: () => Promise<string>, signal?: AbortSignal) => {
    if (!signal) return load();
    return new Promise<string>((resolve, reject) => {
        const abort = () =>
            reject(new DOMException('osu! API aborted', 'AbortError'));
        if (signal.aborted) {
            abort();
            return;
        }
        signal.addEventListener('abort', abort, { once: true });
        const cleanup = () => signal.removeEventListener('abort', abort);
        load().then(
            (token) => {
                cleanup();
                resolve(token);
            },
            (error: unknown) => {
                cleanup();
                reject(error);
            }
        );
    });
};

const waitForToken = (auth: OsuApiOptions['auth'], signal?: AbortSignal) =>
    waitForPromise(() => auth.token(), signal);

const requestFailure = (signal: AbortSignal) => {
    if (signal.aborted) {
        const timeout =
            signal.reason instanceof DOMException &&
            signal.reason.name === 'TimeoutError';
        return new DOMException(
            timeout ? 'osu! API timed out' : 'osu! API aborted',
            timeout ? 'TimeoutError' : 'AbortError'
        );
    }
    return new RetryableOsuApiError('osu! API request failed');
};

export const retryableStatus = (response: Response) =>
    response.status === TOO_MANY_REQUESTS ||
    response.status >= SERVER_ERROR ||
    (response.status === FORBIDDEN &&
        response.headers.get('content-type')?.includes('text/html') &&
        response.headers.get('cf-mitigated') === 'challenge');

export const createOsuApi = ({ auth, fetch, signal }: OsuApiOptions) => {
    const send = async ({
        route,
        options: { method = 'GET', body },
        token
    }: {
        route: string;
        options: ApiRequest;
        token: string;
    }) => {
        const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
        const requestSignal = signal
            ? AbortSignal.any([signal, timeout])
            : timeout;
        if (requestSignal.aborted) throw requestFailure(requestSignal);
        const response = await fetch(`${API_URL}${route}`, {
            method,
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: requestSignal
        }).catch(() => {
            throw requestFailure(requestSignal);
        });
        return { response, requestSignal };
    };

    return {
        request: async (
            route: string,
            options: ApiRequest = {}
        ): Promise<unknown> => {
            let token = await waitForToken(auth, signal);
            let { response, requestSignal } = await send({
                route,
                options,
                token
            });
            if (response.status === UNAUTHORIZED && auth.forceRefresh) {
                try {
                    await response.body?.cancel();
                } catch {
                    // Body cleanup must not block refreshing a revoked token.
                }
                token = await waitForPromise(
                    () => auth.forceRefresh!(token),
                    signal
                );
                ({ response, requestSignal } = await send({
                    route,
                    options,
                    token
                }));
            }
            if (!response.ok) {
                const retryable = retryableStatus(response);
                const error = retryable
                    ? new RetryableOsuApiError(
                          `osu! API HTTP ${response.status} (${route.split('?')[0]})`,
                          {
                              statusCode: response.status,
                              retryAfterMs:
                                  response.status === TOO_MANY_REQUESTS
                                      ? parseRetryAfterMs(
                                            response.headers.get('retry-after')
                                        )
                                      : undefined
                          }
                      )
                    : new DomainError(
                          `osu! API HTTP ${response.status} (${route.split('?')[0]})`
                      );
                try {
                    await response.body?.cancel();
                } catch {
                    // Body cleanup must not replace the safe HTTP status error.
                    throw error;
                }
                throw error;
            }
            return response.json().catch(() => {
                throw requestFailure(requestSignal);
            });
        }
    };
};

export type OsuApi = ReturnType<typeof createOsuApi>;
