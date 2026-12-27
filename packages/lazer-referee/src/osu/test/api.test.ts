/* eslint-disable security/detect-non-literal-fs-filename -- temporary test files */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DomainError } from '@lazer-mm/domain';

import { createLazerRest } from '../../lazer/rest';
import { createOsuApi, isRetryableOsuApiError } from '../api';
import { type OsuAuthOptions, createOsuAuth } from '../auth';
import { createOsuClient } from '../client';

const NOW = new Date('2026-09-30T00:00:00Z');
let directory: string;
let options: OsuAuthOptions;

beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'lazer-mm-osu-api-'));
    options = {
        credentials: {
            clientId: 1,
            clientSecret: 'test-secret',
            sourceTokenFile: path.join(directory, 'seed.json'),
            dataDirectory: path.join(directory, 'data')
        },
        clock: () => NOW,
        fetch: vi.fn<typeof fetch>()
    };
    await writeFile(
        options.credentials.sourceTokenFile,
        JSON.stringify({ access_token: 'expired', refresh_token: 'refresh' })
    );
});

afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
});

const abortedFetch = () =>
    vi.fn<typeof fetch>(
        (_url, init) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener(
                    'abort',
                    () => reject(new Error('secret request')),
                    { once: true }
                );
            })
    );

describe('createOsuApi', () => {
    it('shares one OAuth owner between metadata and REST', async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
            if (String(url).endsWith('/oauth/token')) {
                return Response.json({
                    access_token: 'fresh',
                    refresh_token: 'rotated',
                    expires_in: 3600
                });
            }
            return Response.json(
                String(url).endsWith('/me')
                    ? { id: 9, username: 'Ref' }
                    : { id: 100, mode_int: 0, version: 'Map' }
            );
        });
        const shared = { ...options, fetch };
        const auth = createOsuAuth(shared);
        const client = createOsuClient({ ...shared, auth });
        const rest = createLazerRest({ api: createOsuApi({ auth, fetch }) });

        const [map, me] = await Promise.all([client.beatmap(100), rest.me()]);

        expect(map.id).toBe(100);
        expect(me.id).toBe(9);
        expect(
            fetch.mock.calls.filter(([url]) =>
                String(url).endsWith('/oauth/token')
            )
        ).toHaveLength(1);
        expect(
            JSON.parse(
                await readFile(options.credentials.sourceTokenFile, 'utf8')
            ).refresh_token
        ).toBe('refresh');
    });

    it('aborts refresh through the auth lifecycle without writing a token', async () => {
        const controller = new AbortController();
        const fetch = abortedFetch();
        const started = vi.fn();
        fetch.mockImplementationOnce((_url, init) => {
            started();
            return new Promise((_resolve, reject) =>
                init?.signal?.addEventListener(
                    'abort',
                    () => reject(new Error('refresh secret')),
                    { once: true }
                )
            );
        });
        const auth = createOsuAuth({
            ...options,
            fetch,
            signal: controller.signal
        });
        const pending = createOsuApi({
            auth,
            fetch,
            signal: controller.signal
        }).request('/me');
        const rejection = expect(pending).rejects.toThrow('aborted');
        await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
        controller.abort(new Error('secret cancellation reason'));

        await rejection;
        expect(fetch).toHaveBeenCalledOnce();
        await expect(
            readFile(
                path.join(options.credentials.dataDirectory, 'osu-token.json'),
                'utf8'
            )
        ).rejects.toMatchObject({ code: 'ENOENT' });
        expect(
            await readFile(options.credentials.sourceTokenFile, 'utf8')
        ).toContain('refresh');
    });

    it('cancels a caller waiting on shared refresh without cancelling another caller', async () => {
        let resolve!: (token: string) => void;
        const token = new Promise<string>((done) => {
            resolve = done;
        });
        const auth = { token: () => token };
        const controller = new AbortController();
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValue(Response.json({ id: 9 }));
        const cancelled = createOsuApi({
            auth,
            fetch,
            signal: controller.signal
        }).request('/me');
        const surviving = createOsuApi({ auth, fetch }).request('/me');
        const rejection = expect(cancelled).rejects.toThrow('aborted');
        controller.abort();
        await rejection;
        resolve('fresh');

        await expect(surviving).resolves.toEqual({ id: 9 });
        expect(fetch).toHaveBeenCalledOnce();
    });

    it('combines lifecycle cancellation with the 15-second request timeout', async () => {
        const controller = new AbortController();
        const fetch = abortedFetch();
        const timeout = vi.spyOn(AbortSignal, 'timeout');
        const pending = createOsuApi({
            auth: { token: async () => 'token' },
            fetch,
            signal: controller.signal
        }).request('/me');
        const rejection = expect(pending).rejects.toThrow('aborted');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        expect(timeout).toHaveBeenCalledWith(15_000);
        controller.abort();
        await rejection;
        expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    });

    it('fails at the request deadline', async () => {
        const timeout = new AbortController();
        vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
        const fetch = abortedFetch();
        const pending = createOsuApi({
            auth: { token: async () => 'token' },
            fetch
        }).request('/me');
        const rejection = expect(pending).rejects.toThrow('timed out');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        timeout.abort(new DOMException('deadline', 'TimeoutError'));
        await rejection;
    });

    it.each(['GET', 'POST', 'PUT', 'DELETE'] as const)(
        'supports %s JSON requests',
        async (method) => {
            const fetch = vi
                .fn<typeof globalThis.fetch>()
                .mockResolvedValue(Response.json({ ok: true }));
            await createOsuApi({
                auth: { token: async () => 'token' },
                fetch
            }).request('/rooms/1', { method, body: { value: 1 } });
            expect(fetch.mock.calls[0]?.[1]).toMatchObject({
                method,
                body: '{"value":1}'
            });
        }
    );

    it('keeps the safe HTTP error when response body cancellation rejects', async () => {
        const cancel = vi.fn(() =>
            Promise.reject(new Error('Bearer access-secret refresh-secret'))
        );
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValue(
                new Response(new ReadableStream({ cancel }), { status: 401 })
            );

        const error: unknown = await createOsuApi({
            auth: { token: async () => 'access-secret' },
            fetch
        })
            .request('/me')
            .catch((error_: unknown) => error_);

        expect(cancel).toHaveBeenCalledOnce();
        expect(error).toEqual(new DomainError('osu! API HTTP 401 (/me)'));
        expect(String(error)).not.toMatch(/access-secret|refresh-secret/);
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
        },
        {
            status: 403,
            headers: {
                'content-type': 'application/json',
                server: 'cloudflare'
            },
            retryable: false
        },
        { status: 404, headers: {}, retryable: false }
    ] as const)(
        'classifies HTTP $status for pool retries',
        async ({ status, headers, retryable }) => {
            const fetch = vi
                .fn<typeof globalThis.fetch>()
                .mockResolvedValue(
                    new Response('secret body', { status, headers })
                );
            const error: unknown = await createOsuApi({
                auth: { token: async () => 'access-secret' },
                fetch
            })
                .request('/beatmaps?secret=refresh-secret')
                .catch((error_: unknown) => error_);

            expect(isRetryableOsuApiError(error)).toBe(retryable);
            expect((error as Error).message).toBe(
                `osu! API HTTP ${status} (/beatmaps)`
            );
            expect(String(error)).not.toMatch(
                /access-secret|refresh-secret|secret body/
            );
        }
    );

    it('retries sanitized network failures', async () => {
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockRejectedValue(new Error('Bearer access-secret'));
        const error: unknown = await createOsuApi({
            auth: { token: async () => 'access-secret' },
            fetch
        })
            .request('/beatmaps')
            .catch((error_: unknown) => error_);

        expect(isRetryableOsuApiError(error)).toBe(true);
        expect((error as Error).message).toBe('osu! API request failed');
    });

    it.each(['network', 'json', 'http'])(
        'does not quote tokens from %s errors',
        async (kind) => {
            const fetch = vi.fn<typeof globalThis.fetch>();
            if (kind === 'network')
                fetch.mockRejectedValue(
                    new Error('Bearer access-secret refresh-secret')
                );
            else
                fetch.mockResolvedValue(
                    new Response('access-secret refresh-secret', {
                        status: kind === 'http' ? 401 : 200
                    })
                );
            const error: unknown = await createOsuApi({
                auth: { token: async () => 'access-secret' },
                fetch
            })
                .request('/me?secret=refresh-secret')
                .catch((error_: unknown) => error_);
            expect(error).toBeInstanceOf(Error);
            expect(String(error)).not.toMatch(/access-secret|refresh-secret/);
        }
    );

    it('force-refreshes once on HTTP 401 and retries with the fresh token', async () => {
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(new Response('expired', { status: 401 }))
            .mockResolvedValueOnce(Response.json({ id: 77 }));
        const forceRefresh = vi.fn(async () => 'fresh-token');
        const api = createOsuApi({
            auth: { token: async () => 'stale-token', forceRefresh },
            fetch
        });

        await expect(api.request('/me')).resolves.toEqual({ id: 77 });
        expect(forceRefresh).toHaveBeenCalledExactlyOnceWith('stale-token');
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(
            (fetch.mock.calls[1]?.[1]?.headers as Record<string, string>)
                .Authorization
        ).toBe('Bearer fresh-token');
    });
});
