/* eslint-disable security/detect-non-literal-fs-filename -- temporary test files */
import {
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    rm,
    stat,
    writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DomainError } from '@lazer-mm/domain';

import type { DiagnosticSink } from '../../diagnostics';
import { isRetryableOsuApiError } from '../api';
import { type OsuCredentials, createOsuAuth } from '../auth';

const NOW = new Date('2026-09-29T12:00:00.000Z');
const NOW_SECONDS = NOW.getTime() / 1000;
const SECRET = 'osu-secret-'.padEnd(40, 's');

const jwt = (exp: number) =>
    [
        'header',
        Buffer.from(JSON.stringify({ exp })).toString('base64url'),
        'signature'
    ].join('.');

let directory: string;
let credentials: OsuCredentials;

beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'lazer-mm-osu-auth-'));
    credentials = {
        clientId: 12_345,
        clientSecret: SECRET,
        sourceTokenFile: path.join(directory, 'token.json'),
        dataDirectory: path.join(directory, 'data')
    };
});

afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
});

const cachedFile = () => path.join(credentials.dataDirectory, 'osu-token.json');

const writeSeed = (token: object) =>
    writeFile(credentials.sourceTokenFile, JSON.stringify(token));

const oauthAnswer = (body: unknown, status = 200) =>
    Response.json(body, { status });

const createAuth = (
    fetch: typeof globalThis.fetch,
    diagnostic?: DiagnosticSink
) => createOsuAuth({ credentials, fetch, clock: () => NOW, diagnostic });

const fetchAnswering = (...answers: Response[]) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const answer of answers) {
        fetch.mockResolvedValueOnce(answer);
    }

    return fetch;
};

describe('createOsuAuth', () => {
    it('uses a seed token that is not about to expire', async () => {
        const accessToken = jwt(NOW_SECONDS + 3600);
        await writeSeed({ access_token: accessToken, refresh_token: 'r1' });
        const fetch = fetchAnswering();

        await expect(createAuth(fetch).token()).resolves.toBe(accessToken);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('prefers the cached token over the seed file', async () => {
        await writeSeed({ access_token: jwt(NOW_SECONDS - 1) });
        const cached = jwt(NOW_SECONDS + 3600);
        await mkdir(credentials.dataDirectory);
        await writeFile(cachedFile(), JSON.stringify({ access_token: cached }));

        await expect(createAuth(fetchAnswering()).token()).resolves.toBe(
            cached
        );
    });

    it('falls back to expires_at when the token is not a JWT', async () => {
        await writeSeed({
            access_token: 'opaque',
            expires_at: NOW_SECONDS + 3600
        });

        await expect(createAuth(fetchAnswering()).token()).resolves.toBe(
            'opaque'
        );
    });

    it('refreshes a token that expires within two minutes', async () => {
        await writeSeed({
            access_token: jwt(NOW_SECONDS + 119),
            refresh_token: 'r1'
        });
        const fetch = fetchAnswering(
            oauthAnswer({
                access_token: 'fresh',
                refresh_token: 'r2',
                expires_in: 86_400,
                token_type: 'Bearer'
            })
        );

        await expect(createAuth(fetch).token()).resolves.toBe('fresh');

        expect(fetch).toHaveBeenCalledOnce();
        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(url).toBe('https://osu.ppy.sh/oauth/token');
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({
            client_id: 12_345,
            client_secret: SECRET,
            grant_type: 'refresh_token',
            refresh_token: 'r1'
        });
        expect(JSON.parse(await readFile(cachedFile(), 'utf8'))).toEqual({
            access_token: 'fresh',
            refresh_token: 'r2',
            expires_in: 86_400,
            token_type: 'Bearer',
            expires_at: NOW_SECONDS + 86_400
        });
        expect(await readdir(credentials.dataDirectory)).toEqual([
            'osu-token.json'
        ]);
    });

    it('reads the refreshed token back without another refresh', async () => {
        await writeSeed({ access_token: 'old', refresh_token: 'r1' });
        const fetch = fetchAnswering(
            oauthAnswer({ access_token: 'fresh', expires_in: 86_400 })
        );
        const auth = createAuth(fetch);

        await auth.token();

        await expect(auth.token()).resolves.toBe('fresh');
        expect(fetch).toHaveBeenCalledOnce();
    });

    // Windows has no POSIX file modes; CI runs this on Linux.
    it.skipIf(process.platform === 'win32')(
        'writes the cached token readable by the owner only',
        async () => {
            await writeSeed({ access_token: 'old', refresh_token: 'r1' });

            await createAuth(
                fetchAnswering(
                    oauthAnswer({ access_token: 'fresh', expires_in: 60 })
                )
            ).token();

            const { mode } = await stat(cachedFile());

            expect(mode & 0o777).toBe(0o600);
        }
    );

    it('shares one refresh between concurrent callers', async () => {
        await writeSeed({ access_token: 'old', refresh_token: 'r1' });
        const fetch = fetchAnswering(
            oauthAnswer({ access_token: 'fresh', expires_in: 86_400 })
        );
        const diagnostic = vi.fn<DiagnosticSink>();
        const auth = createAuth(fetch, diagnostic);

        await expect(
            Promise.all([auth.token(), auth.token()])
        ).resolves.toEqual(['fresh', 'fresh']);
        expect(fetch).toHaveBeenCalledOnce();
        expect(diagnostic.mock.calls.map(([event]) => event.event)).toEqual([
            'osu.oauth.refresh.started',
            'osu.oauth.refresh.succeeded'
        ]);
        expect(diagnostic).toHaveBeenLastCalledWith({
            event: 'osu.oauth.refresh.succeeded',
            stage: 'cache-write',
            httpStatus: 200,
            durationMs: expect.any(Number)
        });
    });

    it('asks for a new login without a refresh token', async () => {
        await writeSeed({ access_token: 'old' });

        await expect(createAuth(fetchAnswering()).token()).rejects.toThrow(
            new DomainError('Нужен повторный вход в osu!: нет refresh token.')
        );
    });

    it('reports a refused refresh and retries on the next call', async () => {
        await writeSeed({ access_token: 'old', refresh_token: 'r1' });
        const fetch = fetchAnswering(
            oauthAnswer({ error: 'invalid_grant' }, 401),
            oauthAnswer({ access_token: 'fresh', expires_in: 86_400 })
        );
        const auth = createAuth(fetch);

        await expect(auth.token()).rejects.toThrow(
            new DomainError(
                'osu! OAuth HTTP 401; re-authenticate the referee OAuth session and import a fresh token.json.'
            )
        );
        await expect(auth.token()).resolves.toBe('fresh');
    });

    it.each([
        { status: 429, headers: {}, retryable: true },
        { status: 503, headers: {}, retryable: true },
        {
            status: 403,
            headers: {
                'content-type': 'text/html',
                'cf-mitigated': 'challenge'
            },
            retryable: true
        },
        {
            status: 403,
            headers: {
                'content-type': 'text/html',
                server: 'cloudflare',
                'cf-ray': 'test-ray'
            },
            retryable: false
        }
    ] as const)(
        'classifies OAuth HTTP $status for pool retries',
        async ({ status, headers, retryable }) => {
            await writeSeed({ access_token: 'old', refresh_token: 'r1' });
            const fetch = fetchAnswering(
                new Response('private body', { status, headers })
            );
            const error: unknown = await createAuth(fetch)
                .token()
                .catch((error_: unknown) => error_);

            expect(isRetryableOsuApiError(error)).toBe(retryable);
            expect(String(error)).toContain(`osu! OAuth HTTP ${status}`);
            expect(String(error)).not.toContain('private body');
        }
    );

    it('refuses an answer without an access token', async () => {
        await writeSeed({ access_token: 'old', refresh_token: 'r1' });

        await expect(
            createAuth(
                fetchAnswering(oauthAnswer({ expires_in: 86_400 }))
            ).token()
        ).rejects.toThrow(new DomainError('osu! не выдал access token.'));
    });

    it('reports a malformed token file without quoting it', async () => {
        await writeFile(
            credentials.sourceTokenFile,
            `{"access_token":"${SECRET}"`
        );

        const error: unknown = await createAuth(fetchAnswering())
            .token()
            .catch((error_: unknown) => error_);

        expect(error).toEqual(new Error('osu! token file is not valid JSON'));
    });

    it('reports a malformed OAuth answer without quoting it', async () => {
        await writeSeed({ access_token: 'old', refresh_token: 'r1' });
        // V8 would quote the text before N: the tail of the refresh token.
        const fetch = fetchAnswering(
            new Response(
                `{"access_token":"fresh","refresh_token":"${SECRET}","x":N}`
            )
        );

        const error: unknown = await createAuth(fetch)
            .token()
            .catch((error_: unknown) => error_);

        expect(error).toEqual(new Error('osu! OAuth answer is not valid JSON'));
        expect(String(error)).not.toContain(SECRET.slice(-4));
    });

    it('keeps the safe OAuth HTTP error when response body cancellation rejects', async () => {
        await writeSeed({ access_token: 'old', refresh_token: 'r1' });
        const cancel = vi.fn(() =>
            Promise.reject(new Error(`${SECRET} refresh-token`))
        );
        const response = new Response(new ReadableStream({ cancel }), {
            status: 401
        });

        const error: unknown = await createAuth(fetchAnswering(response))
            .token()
            .catch((error_: unknown) => error_);

        expect(cancel).toHaveBeenCalledOnce();
        expect(error).toEqual(
            new DomainError(
                'osu! OAuth HTTP 401; re-authenticate the referee OAuth session and import a fresh token.json.'
            )
        );
        expect(String(error)).not.toContain(SECRET);
        expect(String(error)).not.toContain('refresh-token');
    });

    it('does not expose credentials from an OAuth network error', async () => {
        await writeSeed({ access_token: 'old', refresh_token: 'r1' });
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockRejectedValue(new Error(`${SECRET} refresh-token`));

        const error: unknown = await createAuth(fetch)
            .token()
            .catch((error_: unknown) => error_);
        expect(isRetryableOsuApiError(error)).toBe(true);
        expect((error as Error).message).toBe('osu! OAuth request failed');
    });

    it('retries a safe OAuth body read failure', async () => {
        await writeSeed({ access_token: 'old', refresh_token: 'r1' });
        const response = new Response(
            new ReadableStream({
                start(controller) {
                    controller.error(new Error(SECRET));
                }
            })
        );
        const diagnostic = vi.fn<DiagnosticSink>();
        const error: unknown = await createAuth(
            fetchAnswering(response),
            diagnostic
        )
            .token()
            .catch((error_: unknown) => error_);

        expect(isRetryableOsuApiError(error)).toBe(true);
        expect((error as Error).message).toBe(
            'osu! OAuth answer could not be read'
        );
        expect(String(error)).not.toContain(SECRET);
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(SECRET);
    });

    it.each([
        {
            scenario: 'HTTP refusal',
            answer: () => oauthAnswer({ error: SECRET }, 401),
            stage: 'request',
            errorType: 'http',
            httpStatus: 401,
            errorName: 'DomainError',
            message: 'osu! OAuth HTTP 401'
        },
        {
            scenario: 'malformed JSON',
            answer: () => new Response(`{"access_token":"${SECRET}"`),
            stage: 'response',
            errorType: 'invalid-response',
            httpStatus: 200,
            errorName: 'Error',
            message: 'osu! OAuth answer is not valid JSON'
        },
        {
            scenario: 'invalid fields',
            answer: () => oauthAnswer({ refresh_token: SECRET }),
            stage: 'response',
            errorType: 'invalid-response',
            httpStatus: 200,
            errorName: 'DomainError',
            message: 'osu! не выдал access token.'
        }
    ])(
        'reports $scenario without changing the rejection or exposing tokens',
        async (scenario) => {
            await writeSeed({ access_token: 'old', refresh_token: SECRET });
            const diagnostic = vi.fn<DiagnosticSink>();
            const fetch = fetchAnswering(scenario.answer());
            await expect(createAuth(fetch, diagnostic).token()).rejects.toThrow(
                scenario.message
            );
            expect(diagnostic.mock.calls.map(([event]) => event.event)).toEqual(
                ['osu.oauth.refresh.started', 'osu.oauth.refresh.failed']
            );
            expect(diagnostic).toHaveBeenLastCalledWith({
                event: 'osu.oauth.refresh.failed',
                stage: scenario.stage,
                errorType: scenario.errorType,
                errorName: scenario.errorName,
                httpStatus: scenario.httpStatus,
                durationMs: expect.any(Number)
            });
            const output = JSON.stringify(diagnostic.mock.calls);
            expect(output).not.toContain(SECRET);
            expect(output).not.toContain(credentials.sourceTokenFile);
            expect(output).not.toContain('osu.ppy.sh');
            expect(fetch).toHaveBeenCalledOnce();
        }
    );

    it('reports a network refresh failure without retaining the upstream error', async () => {
        await writeSeed({ access_token: 'old', refresh_token: SECRET });
        const diagnostic = vi.fn<DiagnosticSink>();
        const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(
            Object.assign(
                new Error(`https://osu.ppy.sh/oauth/token?token=${SECRET}`),
                {
                    name: SECRET,
                    stack: SECRET
                }
            )
        );
        await expect(createAuth(fetch, diagnostic).token()).rejects.toThrow(
            'osu! OAuth request failed'
        );
        expect(diagnostic).toHaveBeenLastCalledWith({
            event: 'osu.oauth.refresh.failed',
            stage: 'request',
            errorType: 'network',
            errorName: 'unknown',
            durationMs: expect.any(Number)
        });
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(SECRET);
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(
            'osu.ppy.sh'
        );
    });

    it('retains a bounded native fetch cause code while preserving its safe rejection', async () => {
        await writeSeed({ access_token: 'old', refresh_token: SECRET });
        const diagnostic = vi.fn<DiagnosticSink>();
        const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(
            new TypeError(`https://osu.ppy.sh/oauth/token?token=${SECRET}`, {
                cause: { code: 'ENOTFOUND', message: SECRET, stack: SECRET }
            })
        );
        await expect(createAuth(fetch, diagnostic).token()).rejects.toThrow(
            new Error('osu! OAuth request failed')
        );
        expect(diagnostic).toHaveBeenLastCalledWith({
            event: 'osu.oauth.refresh.failed',
            stage: 'request',
            errorType: 'network',
            errorName: 'TypeError',
            errorCode: 'ENOTFOUND',
            durationMs: expect.any(Number)
        });
        const output = JSON.stringify(diagnostic.mock.calls);
        expect(output).not.toContain(SECRET);
        expect(output).not.toContain('osu.ppy.sh');
    });

    it('distinguishes an OAuth timeout while preserving the original abort error', async () => {
        await writeSeed({ access_token: 'old', refresh_token: SECRET });
        const diagnostic = vi.fn<DiagnosticSink>();
        const timeout = vi
            .spyOn(AbortSignal, 'timeout')
            .mockReturnValue(AbortSignal.abort());
        try {
            const fetch = vi
                .fn<typeof globalThis.fetch>()
                .mockRejectedValue(new Error(SECRET));
            const error: unknown = await createAuth(fetch, diagnostic)
                .token()
                .catch((error_: unknown) => error_);
            expect(isRetryableOsuApiError(error)).toBe(true);
            expect((error as Error).message).toBe('osu! OAuth timed out');
            expect(diagnostic).toHaveBeenLastCalledWith({
                event: 'osu.oauth.refresh.failed',
                stage: 'request',
                errorType: 'timeout',
                errorName: 'Error',
                durationMs: expect.any(Number)
            });
        } finally {
            timeout.mockRestore();
        }
    });

    it('identifies cache-write failure without retaining its file path', async () => {
        await writeSeed({ access_token: 'old', refresh_token: SECRET });
        await mkdir(
            path.join(credentials.dataDirectory, 'osu-token.json.tmp'),
            {
                recursive: true
            }
        );
        const diagnostic = vi.fn<DiagnosticSink>();
        const fetch = fetchAnswering(
            oauthAnswer({ access_token: SECRET, expires_in: 3600 })
        );
        await expect(createAuth(fetch, diagnostic).token()).rejects.toThrow();
        expect(diagnostic).toHaveBeenLastCalledWith(
            expect.objectContaining({
                event: 'osu.oauth.refresh.failed',
                stage: 'cache-write',
                errorType: 'cache-write',
                httpStatus: 200,
                durationMs: expect.any(Number)
            })
        );
        const output = JSON.stringify(diagnostic.mock.calls);
        expect(output).not.toContain(SECRET);
        expect(output).not.toContain(credentials.dataDirectory);
    });

    it('cancellation preserves the old cache and the source token', async () => {
        await writeSeed({ access_token: 'seed', refresh_token: 'source' });
        await mkdir(credentials.dataDirectory);
        const cached = JSON.stringify({
            access_token: 'old',
            refresh_token: 'cached'
        });
        await writeFile(cachedFile(), cached);
        const controller = new AbortController();
        const diagnostic = vi.fn<DiagnosticSink>();
        const fetch = vi.fn<typeof globalThis.fetch>(
            (_url, init) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener(
                        'abort',
                        () => reject(new Error(SECRET)),
                        { once: true }
                    );
                })
        );
        const auth = createOsuAuth({
            credentials,
            fetch,
            clock: () => NOW,
            signal: controller.signal,
            diagnostic
        });
        const token = auth.token();
        const rejected = expect(token).rejects.toThrow('osu! OAuth aborted');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        controller.abort();
        await rejected;
        expect(diagnostic).toHaveBeenLastCalledWith({
            event: 'osu.oauth.refresh.failed',
            stage: 'request',
            errorType: 'aborted',
            errorName: 'Error',
            durationMs: expect.any(Number)
        });

        expect(await readFile(cachedFile(), 'utf8')).toBe(cached);
        expect(await readdir(credentials.dataDirectory)).toEqual([
            'osu-token.json'
        ]);
        expect(
            JSON.parse(await readFile(credentials.sourceTokenFile, 'utf8'))
                .refresh_token
        ).toBe('source');
    });

    it('replaces the cached token after verifying with osu! /api/v2/me and uses it immediately', async () => {
        await writeSeed({ access_token: 'dead-seed', refresh_token: 'dead-r' });
        const freshAccess = jwt(NOW_SECONDS + 7200);
        const freshRefresh = `fresh-refresh-${SECRET}`;
        const diagnostic = vi.fn<DiagnosticSink>();
        const fetch = fetchAnswering(
            oauthAnswer({ id: 777_001, username: 'RefereeBot' })
        );
        const auth = createAuth(fetch, diagnostic);

        const replaced = await auth.replaceToken(
            `\uFEFF${JSON.stringify({
                access_token: freshAccess,
                refresh_token: freshRefresh,
                token_type: 'Bearer'
            })}`
        );

        expect(replaced).toEqual({
            osuId: 777_001,
            username: 'RefereeBot',
            expiresAt: new Date((NOW_SECONDS + 7200) * 1000).toISOString()
        });
        expect(fetch).toHaveBeenCalledOnce();
        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(url).toBe('https://osu.ppy.sh/api/v2/me');
        expect(init?.method).toBe('GET');
        expect(init?.headers).toMatchObject({
            Authorization: `Bearer ${freshAccess}`
        });
        expect(JSON.parse(await readFile(cachedFile(), 'utf8'))).toEqual({
            access_token: freshAccess,
            refresh_token: freshRefresh,
            token_type: 'Bearer'
        });
        await expect(auth.token()).resolves.toBe(freshAccess);
        expect(fetch).toHaveBeenCalledOnce();
        expect(diagnostic).toHaveBeenCalledWith({
            event: 'osu.oauth.token.replaced',
            stage: 'cache-write'
        });
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(
            freshAccess
        );
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(
            freshRefresh
        );
    });

    it('rejects malformed, incomplete, expired, or unauthorized replacement tokens without overwriting cache', async () => {
        await mkdir(credentials.dataDirectory, { recursive: true });
        const existing = JSON.stringify({
            access_token: 'existing-token',
            refresh_token: 'existing-refresh'
        });
        await writeFile(cachedFile(), existing);
        const fetch = fetchAnswering(
            oauthAnswer({ authentication: 'basic' }, 401)
        );
        const auth = createAuth(fetch);

        const badJsonError: unknown = await auth
            .replaceToken(`{"access_token":"${SECRET}"`)
            .catch((error: unknown) => error);
        expect(badJsonError).toBeInstanceOf(DomainError);
        expect(String(badJsonError)).toContain('Некорректный JSON');
        expect(String(badJsonError)).not.toContain(SECRET);

        await expect(
            auth.replaceToken(JSON.stringify({ access_token: 'only-access' }))
        ).rejects.toThrow(DomainError);

        await expect(
            auth.replaceToken(
                JSON.stringify({
                    access_token: jwt(NOW_SECONDS + 30),
                    refresh_token: 'r-expired'
                })
            )
        ).rejects.toThrow(DomainError);
        expect(fetch).not.toHaveBeenCalled();

        const unauthorizedError: unknown = await auth
            .replaceToken(
                JSON.stringify({
                    access_token: jwt(NOW_SECONDS + 7200),
                    refresh_token: SECRET
                })
            )
            .catch((error: unknown) => error);
        expect(unauthorizedError).toBeInstanceOf(DomainError);
        expect(String(unauthorizedError)).toContain('HTTP 401');
        expect(String(unauthorizedError)).not.toContain(SECRET);

        expect(await readFile(cachedFile(), 'utf8')).toBe(existing);
    });

    it('forceRefresh rotates a not-yet-expired token once and skips when already rotated', async () => {
        await writeSeed({
            access_token: jwt(NOW_SECONDS + 7200),
            refresh_token: 'r1'
        });
        const freshAccess = jwt(NOW_SECONDS + 14_400);
        const fetch = fetchAnswering(
            oauthAnswer({
                access_token: freshAccess,
                refresh_token: 'r2',
                expires_in: 14_400
            })
        );
        const auth = createAuth(fetch);
        const initial = await auth.token();
        expect(fetch).not.toHaveBeenCalled();

        const [first, second] = await Promise.all([
            auth.forceRefresh(initial),
            auth.forceRefresh(initial)
        ]);
        expect(first).toBe(freshAccess);
        expect(second).toBe(freshAccess);
        expect(fetch).toHaveBeenCalledOnce();

        // A late caller presenting the old failedToken gets the already-rotated token without another refresh.
        await expect(auth.forceRefresh(initial)).resolves.toBe(freshAccess);
        expect(fetch).toHaveBeenCalledOnce();
    });
});
