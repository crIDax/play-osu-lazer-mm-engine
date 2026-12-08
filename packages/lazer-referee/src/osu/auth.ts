/* eslint-disable security/detect-non-literal-fs-filename -- the paths come from
   engine config (OSU_TOKEN_FILE, ENGINE_DATA_DIR), never from a request. */
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import { DomainError, ensure } from '@lazer-mm/domain';

import type { Clock } from '../clock';
import {
    type DiagnosticErrorType,
    type DiagnosticFailure,
    type DiagnosticSink,
    type RuntimeDiagnostic,
    diagnosticDuration,
    diagnosticError,
    emitDiagnostic
} from '../diagnostics';
import { RetryableOsuApiError, retryableStatus } from './api';

const OAUTH_URL = 'https://osu.ppy.sh/oauth/token';
const OAUTH_TIMEOUT_MS = 20_000;
// A token this close to expiry is refreshed first.
const EXPIRY_MARGIN_MS = 120_000;
const CACHED_TOKEN_FILE = 'osu-token.json';
// Owner read/write only: the file holds a refresh token.
const OWNER_ONLY = 0o600;

export interface OsuCredentials {
    clientId: number;
    clientSecret: string;
    // Seed token.json from APL Ref; read, never written.
    sourceTokenFile: string;
    // Writable; the refreshed token is cached here.
    dataDirectory: string;
}

export interface OsuAuthOptions {
    credentials: OsuCredentials;
    fetch: typeof fetch;
    clock: Clock;
    signal?: AbortSignal;
    diagnostic?: DiagnosticSink;
}

const storedTokenSchema = z.object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    // Unix seconds; used when access_token is not a JWT.
    expires_at: z.number().optional()
});

type StoredToken = z.infer<typeof storedTokenSchema>;

// Kept whole on disk: the answer carries the next refresh token.
const refreshedTokenSchema = z.looseObject({
    access_token: z.string().min(1),
    expires_in: z.number()
});

const jwtClaimsSchema = z.object({ exp: z.number() });

const isMissingFile = (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'ENOENT';

// JSON.parse quotes the text it choked on; this text holds tokens.
const parseJson = (text: string, message: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(message);
    }
};

// The cached refresh wins over the seed file.
const readStoredToken = async ({
    sourceTokenFile,
    dataDirectory
}: OsuCredentials): Promise<StoredToken> => {
    const text = await readFile(
        path.join(dataDirectory, CACHED_TOKEN_FILE),
        'utf8'
    ).catch((error: unknown) => {
        if (isMissingFile(error)) {
            return readFile(sourceTokenFile, 'utf8');
        }
        throw error;
    });

    const token = storedTokenSchema.safeParse(
        parseJson(text, 'osu! token file is not valid JSON')
    );
    ensure(token.success, 'osu! token file has invalid fields');
    return token.data;
};

// osu! access tokens are JWTs: exp is authoritative, expires_at the
// fallback.
const expiresAtSeconds = (token: StoredToken) => {
    const payload = token.access_token.split('.')[1];
    if (payload !== undefined) {
        try {
            const claims = jwtClaimsSchema.safeParse(
                JSON.parse(Buffer.from(payload, 'base64url').toString())
            );
            if (claims.success) {
                return claims.data.exp;
            }
        } catch {
            // Not a JWT payload: expires_at decides.
        }
    }

    return token.expires_at;
};

// Temporary file, synced, then rename: a crash or power loss never leaves
// a half-written token.
const writeCachedToken = async (dataDirectory: string, token: object) => {
    const file = path.join(dataDirectory, CACHED_TOKEN_FILE);
    const temporary = `${file}.tmp`;
    await mkdir(dataDirectory, { recursive: true });
    // A leftover file would keep its old mode; open sets it only on create,
    // and 'wx' refuses a file that reappeared after the rm.
    await rm(temporary, { force: true });
    const handle = await open(temporary, 'wx', OWNER_ONLY);
    try {
        await handle.writeFile(JSON.stringify(token));
        await handle.sync();
    } finally {
        await handle.close();
    }
    await rename(temporary, file);
};

const refreshAbortError = (
    signal: AbortSignal | undefined,
    timeout: AbortSignal
) => {
    const timedOut = !signal?.aborted && timeout.aborted;
    return new DOMException(
        timedOut ? 'osu! OAuth timed out' : 'osu! OAuth aborted',
        timedOut ? 'TimeoutError' : 'AbortError'
    );
};

const ensureRefreshAccepted = async (response: Response) => {
    if (response.ok) return;
    const retryable = retryableStatus(response);
    const ErrorType = retryable ? RetryableOsuApiError : DomainError;
    const failure = new ErrorType(
        `osu! OAuth HTTP ${response.status}${retryable ? '' : '; повторите вход через APL Ref, затем импортируйте новый token.json.'}`
    );
    try {
        // Frees the socket now instead of at garbage collection.
        await response.body?.cancel();
    } catch {
        // Body cleanup must not replace the safe OAuth status error.
        throw failure;
    }
    throw failure;
};

const refresh = async (
    { credentials, fetch, clock, signal, diagnostic }: OsuAuthOptions,
    refreshToken: string
) => {
    const startedAt = performance.now();
    const timeout = AbortSignal.timeout(OAUTH_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let stage: RuntimeDiagnostic['stage'] = 'request';
    let failureType: DiagnosticErrorType = 'network';
    let sourceFailure: DiagnosticFailure | undefined;
    let httpStatus: number | undefined;
    emitDiagnostic(diagnostic, { event: 'osu.oauth.refresh.started', stage });
    try {
        const response = await fetch(OAUTH_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            body: JSON.stringify({
                client_id: credentials.clientId,
                client_secret: credentials.clientSecret,
                grant_type: 'refresh_token',
                refresh_token: refreshToken
            }),
            signal: requestSignal
        }).catch((error: unknown) => {
            sourceFailure = diagnosticError(error, 'network');
            if (requestSignal.aborted) throw refreshAbortError(signal, timeout);
            throw new RetryableOsuApiError('osu! OAuth request failed');
        });
        httpStatus = diagnosticError({ status: response.status }).httpStatus;
        failureType = 'http';
        await ensureRefreshAccepted(response);
        stage = 'response';
        failureType = 'invalid-response';
        const answer = refreshedTokenSchema.safeParse(
            parseJson(
                await response.text().catch((error: unknown) => {
                    sourceFailure = diagnosticError(error, 'invalid-response');
                    if (requestSignal.aborted)
                        throw refreshAbortError(signal, timeout);
                    throw new RetryableOsuApiError(
                        'osu! OAuth answer could not be read'
                    );
                }),
                'osu! OAuth answer is not valid JSON'
            )
        );
        ensure(answer.success, 'osu! не выдал access token.');
        const token = {
            ...answer.data,
            expires_at:
                Math.floor(clock().getTime() / 1000) + answer.data.expires_in
        };
        if (signal?.aborted)
            throw new DOMException('osu! OAuth aborted', 'AbortError');
        stage = 'cache-write';
        failureType = 'cache-write';
        await writeCachedToken(credentials.dataDirectory, token);
        emitDiagnostic(diagnostic, {
            event: 'osu.oauth.refresh.succeeded',
            stage,
            durationMs: diagnosticDuration(startedAt),
            httpStatus
        });

        return token.access_token;
    } catch (error) {
        const failure = sourceFailure ?? diagnosticError(error, failureType);
        if (stage !== 'cache-write' && requestSignal.aborted)
            failure.errorType = signal?.aborted ? 'aborted' : 'timeout';
        emitDiagnostic(diagnostic, {
            event: 'osu.oauth.refresh.failed',
            stage,
            durationMs: diagnosticDuration(startedAt),
            ...failure,
            ...(httpStatus === undefined ? {} : { httpStatus })
        });
        throw error;
    }
};

const loadToken = async (options: OsuAuthOptions) => {
    if (options.signal?.aborted)
        throw new DOMException('osu! OAuth aborted', 'AbortError');
    const token = await readStoredToken(options.credentials);
    if (options.signal?.aborted)
        throw new DOMException('osu! OAuth aborted', 'AbortError');
    const expiresAt = expiresAtSeconds(token);
    if (
        expiresAt !== undefined &&
        expiresAt * 1000 > options.clock().getTime() + EXPIRY_MARGIN_MS
    ) {
        return token.access_token;
    }
    ensure(
        token.refresh_token,
        'Нужен повторный вход в osu!: нет refresh token.'
    );

    return refresh(options, token.refresh_token);
};

// legacy/lazer.js OsuAuth. Concurrent callers share one load, so a token
// is refreshed once, not once per request.
export const createOsuAuth = (options: OsuAuthOptions) => {
    let pending: Promise<string> | undefined;

    return {
        token: (): Promise<string> => {
            pending ??= loadToken(options).finally(() => {
                pending = undefined;
            });

            return pending;
        }
    };
};

export type OsuAuth = ReturnType<typeof createOsuAuth>;
