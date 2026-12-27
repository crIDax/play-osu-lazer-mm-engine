/* eslint-disable security/detect-non-literal-fs-filename -- temporary test files */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DomainError, type Mode } from '@lazer-mm/domain';

import { createOsuClient } from '../client';

const NOW = new Date('2026-09-29T12:00:00.000Z');
const ACCESS_TOKEN = 'access-token';

let directory: string;
let fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;

beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'lazer-mm-osu-client-'));
    await writeFile(
        path.join(directory, 'token.json'),
        JSON.stringify({
            access_token: ACCESS_TOKEN,
            expires_at: NOW.getTime() / 1000 + 3600
        })
    );
    fetch = vi.fn<typeof globalThis.fetch>();
});

afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
});

const createClient = () =>
    createOsuClient({
        credentials: {
            clientId: 1,
            clientSecret: 'secret',
            sourceTokenFile: path.join(directory, 'token.json'),
            dataDirectory: path.join(directory, 'data')
        },
        fetch,
        clock: () => NOW
    });

const answer = (body: unknown, status = 200) => {
    fetch.mockResolvedValueOnce(Response.json(body, { status }));
};

const MANIA = {
    id: 2,
    username: 'Keys',
    location: 'MM-0123456789abcdef',
    statistics: {
        global_rank: 900,
        variants: [
            { variant: '4k', global_rank: 40 },
            { variant: '7k', global_rank: null }
        ]
    }
};

it('reads playlist scores through the existing authenticated client', async () => {
    answer({ scores: [], total: 0, cursor_string: null });

    await expect(createClient().getPlaylistScores(11, 22)).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
        'https://osu.ppy.sh/api/v2/rooms/11/playlist/22/scores',
        expect.objectContaining({
            method: 'GET',
            headers: expect.objectContaining({
                Authorization: `Bearer ${ACCESS_TOKEN}`
            })
        })
    );
});

describe('createOsuClient().user', () => {
    it('reads the profile with the access token', async () => {
        answer({
            id: 2,
            username: 'Alpha',
            country_code: 'RU',
            join_date: '2020-05-01T00:00:00+00:00',
            location: 'Moscow',
            statistics: { global_rank: 1234, pp: 5432.5 }
        });

        await expect(createClient().user(2, 'osu')).resolves.toEqual({
            username: 'Alpha',
            countryCode: 'RU',
            location: 'Moscow',
            globalRank: 1234,
            pp: 5432.5,
            joinedAt: new Date('2020-05-01T00:00:00+00:00')
        });

        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(url).toBe('https://osu.ppy.sh/api/v2/users/2/osu');
        expect(new Headers(init?.headers).get('authorization')).toBe(
            `Bearer ${ACCESS_TOKEN}`
        );
        expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it.each<[Mode, string]>([
        ['taiko', '/users/2/taiko'],
        ['catch', '/users/2/fruits'],
        ['mania_4k', '/users/2/mania'],
        ['mania_7k', '/users/2/mania']
    ])('reads %s from %s', async (mode, route) => {
        answer(MANIA);

        await createClient().user(2, mode);

        expect(fetch.mock.calls[0]?.[0]).toBe(
            `https://osu.ppy.sh/api/v2${route}`
        );
    });

    it('ranks mania ladders by key count', async () => {
        answer(MANIA);
        answer(MANIA);
        const client = createClient();

        const fourKeys = await client.user(2, 'mania_4k');
        const sevenKeys = await client.user(2, 'mania_7k');

        expect(fourKeys.globalRank).toBe(40);
        expect(sevenKeys.globalRank).toBeNull();
    });

    it('answers null for an unranked player without statistics', async () => {
        answer({ id: 2, username: 'New', location: null });

        await expect(createClient().user(2, 'osu')).resolves.toEqual({
            username: 'New',
            countryCode: null,
            location: null,
            globalRank: null,
            pp: null,
            joinedAt: null
        });
    });

    it.each([null, 'rus', 'ru', 123])(
        'ignores an invalid country value %s',
        async (countryCode) => {
            answer({ id: 2, username: 'New', country_code: countryCode });
            const profile = await createClient().user(2, 'osu');
            expect(profile.countryCode).toBeNull();
        }
    );

    it('reports an HTTP error with the route', async () => {
        answer({ error: 'not found' }, 404);

        await expect(createClient().user(99, 'catch')).rejects.toThrow(
            new DomainError('osu! API HTTP 404 (/users/99/fruits)')
        );
    });

    it('refuses an answer for another id like a missing id', async () => {
        // osu! falls back to a username lookup: user "99" is not id 99.
        answer({ id: 7, username: '99', location: null });

        await expect(createClient().user(99, 'osu')).rejects.toThrow(
            new DomainError('osu! API HTTP 404 (/users/99/osu)')
        );
    });

    it('bounds OAuth by 20 s and the API request by 15 s', async () => {
        await writeFile(
            path.join(directory, 'token.json'),
            JSON.stringify({ access_token: 'old', refresh_token: 'r1' })
        );
        answer({ access_token: ACCESS_TOKEN, expires_in: 86_400 });
        answer({ id: 2, username: 'Alpha', location: null });
        const timeout = vi.spyOn(AbortSignal, 'timeout');
        try {
            await createClient().user(2, 'osu');

            expect(timeout.mock.calls).toEqual([[20_000], [15_000]]);
        } finally {
            timeout.mockRestore();
        }
    });
});

const BEATMAP = { id: 100, mode_int: 0, version: 'Test' };

describe('createOsuClient().beatmap', () => {
    it('reads one beatmap', async () => {
        answer(BEATMAP);

        await expect(createClient().beatmap(100)).resolves.toEqual(BEATMAP);

        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(url).toBe('https://osu.ppy.sh/api/v2/beatmaps/100');
        expect(init?.method).toBe('GET');
        expect(init?.body).toBeUndefined();
    });

    // A lookup that falls back to another map, or an answer engine cannot
    // read: never metadata for the wrong map.
    it.each([
        ['another map', { ...BEATMAP, id: 101 }],
        ['an unreadable answer', { id: 100 }]
    ])('refuses %s', async (_case, body) => {
        answer(body);

        await expect(createClient().beatmap(100)).rejects.toThrow(
            new DomainError('API вернул другую карту.')
        );
    });
});

describe('createOsuClient().beatmaps', () => {
    it('reads a batch and leaves out unreadable entries', async () => {
        answer({ beatmaps: [BEATMAP, { id: 'x' }, { ...BEATMAP, id: 102 }] });

        await expect(createClient().beatmaps([100, 101, 102])).resolves.toEqual(
            [BEATMAP, { ...BEATMAP, id: 102 }]
        );

        const [url] = fetch.mock.calls[0] ?? [];
        expect(url).toBe(
            'https://osu.ppy.sh/api/v2/beatmaps?ids[]=100&ids[]=101&ids[]=102'
        );
    });

    it('refuses an answer without a list', async () => {
        answer({});

        await expect(createClient().beatmaps([100])).rejects.toThrow(
            new DomainError('API не вернул список карт.')
        );
    });
});

describe('createOsuClient().beatmapAttributes', () => {
    it('posts the ruleset and the mods', async () => {
        answer({ attributes: { star_rating: 4.12, max_combo: 321 } });

        await expect(
            createClient().beatmapAttributes(100, {
                rulesetId: 0,
                mods: [{ acronym: 'HR' }]
            })
        ).resolves.toEqual({ star_rating: 4.12, max_combo: 321 });

        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(url).toBe('https://osu.ppy.sh/api/v2/beatmaps/100/attributes');
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({
            ruleset_id: 0,
            mods: [{ acronym: 'HR' }]
        });
    });

    it('refuses an answer without a star rating', async () => {
        answer({ attributes: { max_combo: 321 } });

        await expect(
            createClient().beatmapAttributes(100, { rulesetId: 0, mods: [] })
        ).rejects.toThrow(new DomainError('API не вернул сложность карты.'));
    });
});
