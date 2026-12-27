import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';

import type { Mode } from '@lazer-mm/domain';

import { createOsuClient, createPoolMetadata } from '../osu';

export interface FakeOsuAccount {
    username: string;
    countryCode?: string | null;
    location?: string | null;
    ranks?: Partial<Record<Mode, number>>;
    pp?: number | Partial<Record<Mode, number>>;
    joinedAt?: Date | string | null;
}

const USER_ROUTE = /^https:\/\/osu\.ppy\.sh\/api\/v2\/users\/(\d+)\/(\w+)$/;

// osu! ruleset path → the ladder whose rank it reports (mania: variants).
const RULESET_MODES: Readonly<Record<string, Mode>> = {
    osu: 'osu',
    taiko: 'taiko',
    fruits: 'catch'
};

interface UserRequest {
    osuId: number;
    ruleset: string;
}

const userAnswer = (
    account: FakeOsuAccount,
    { osuId, ruleset }: UserRequest
) => {
    const rank = (mode: Mode | undefined) =>
        mode === undefined ? null : (account.ranks?.[mode] ?? null);
    const pp = (mode: Mode | undefined) => {
        if (typeof account.pp === 'number') return account.pp;
        return mode === undefined ? null : (account.pp?.[mode] ?? null);
    };
    const statistics =
        ruleset === 'mania'
            ? {
                  global_rank: null,
                  pp: typeof account.pp === 'number' ? account.pp : null,
                  variants: [
                      {
                          variant: '4k',
                          global_rank: rank('mania_4k'),
                          pp: pp('mania_4k')
                      },
                      {
                          variant: '7k',
                          global_rank: rank('mania_7k'),
                          pp: pp('mania_7k')
                      }
                  ]
              }
            : {
                  global_rank: rank(RULESET_MODES[ruleset]),
                  pp: pp(RULESET_MODES[ruleset])
              };

    const joinDate =
        account.joinedAt instanceof Date
            ? account.joinedAt.toISOString()
            : (account.joinedAt ?? null);

    return {
        id: osuId,
        username: account.username,
        country_code: account.countryCode,
        join_date: joinDate,
        location: account.location ?? null,
        statistics
    };
};

// legacy/test/editor.test.js meta(): every fake map is the same map.
export interface FakeOsuBeatmap {
    // osu! mode_int; 0 by default
    modeInt?: number;
    // CS, which is the key count of a mania map; 4 by default
    keys?: number;
    checksum?: string;
    starRating?: number;
    // Star rating with mods; null: the answer has none.
    modStarRating?: number | null;
}

export type FakeOsuBeatmaps = Record<number, FakeOsuBeatmap>;

export const FAKE_CHECKSUM = 'osu-checksum';
export const FAKE_MOD_STAR_RATING = 4.12;
const FAKE_CS = 4;
const FAKE_STAR_RATING = 3;
const FAKE_MAX_COMBO = 321;
const FAKE_NOW = new Date('2026-09-29T12:00:00.000Z');

const BEATMAPS_URL = 'https://osu.ppy.sh/api/v2/beatmaps?';
const BEATMAP_ROUTE =
    /^https:\/\/osu\.ppy\.sh\/api\/v2\/beatmaps\/(\d+)(\/attributes)?$/;

const beatmapAnswer = (id: number, beatmap: FakeOsuBeatmap) => ({
    id,
    mode_int: beatmap.modeInt ?? 0,
    checksum: beatmap.checksum ?? FAKE_CHECKSUM,
    cs: beatmap.keys ?? FAKE_CS,
    ar: 9,
    accuracy: 8,
    drain: 6,
    bpm: 180,
    hit_length: 80,
    total_length: 90,
    version: 'Test',
    difficulty_rating: beatmap.starRating ?? FAKE_STAR_RATING,
    beatmapset: {
        artist: 'A',
        title: 'B',
        creator: 'Mapper',
        covers: { list: 'https://assets.ppy.sh/beatmaps/1/covers/list.jpg' }
    }
});

const attributesAnswer = ({ modStarRating }: FakeOsuBeatmap) => {
    const starRating =
        modStarRating === undefined ? FAKE_MOD_STAR_RATING : modStarRating;

    return {
        attributes:
            starRating === null
                ? { max_combo: FAKE_MAX_COMBO }
                : { star_rating: starRating, max_combo: FAKE_MAX_COMBO }
    };
};

const userResponse = (
    url: string,
    accounts: Record<number, FakeOsuAccount>
): Response | undefined => {
    const route = USER_ROUTE.exec(url);
    const account = route ? accounts[Number(route[1])] : undefined;
    if (!route || account === undefined) {
        return undefined;
    }

    return Response.json(
        userAnswer(account, {
            osuId: Number(route[1]),
            ruleset: route[2] ?? ''
        })
    );
};

const beatmapResponse = (
    url: string,
    beatmaps: FakeOsuBeatmaps
): Response | undefined => {
    if (url.startsWith(BEATMAPS_URL)) {
        const ids = new URL(url).searchParams.getAll('ids[]').map(Number);

        return Response.json({
            beatmaps: ids.flatMap((id) => {
                const beatmap = beatmaps[id];

                return beatmap === undefined
                    ? []
                    : [beatmapAnswer(id, beatmap)];
            })
        });
    }
    const route = BEATMAP_ROUTE.exec(url);
    const beatmap = route ? beatmaps[Number(route[1])] : undefined;
    if (!route || beatmap === undefined) {
        return undefined;
    }

    return Response.json(
        route[2] === undefined
            ? beatmapAnswer(Number(route[1]), beatmap)
            : attributesAnswer(beatmap)
    );
};

// The token never expires, so nothing is refreshed or written.
const TOKEN_FILE = fileURLToPath(new URL('osu-token.json', import.meta.url));
const UNUSED_DATA_DIRECTORY = fileURLToPath(
    new URL('osu-data-unused', import.meta.url)
);

// A real osu! client on a fake fetch: users from `accounts`, maps (one,
// a batch, attributes) from `beatmaps`, anything else 404.
export const createFakeOsu = (
    accounts: Record<number, FakeOsuAccount>,
    beatmaps: FakeOsuBeatmaps = {}
) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = String(input);

        return (
            userResponse(url, accounts) ??
            beatmapResponse(url, beatmaps) ??
            Response.json({ error: 'Not Found' }, { status: 404 })
        );
    });
    const osu = createOsuClient({
        credentials: {
            clientId: 1,
            clientSecret: 'unused',
            sourceTokenFile: TOKEN_FILE,
            dataDirectory: UNUSED_DATA_DIRECTORY
        },
        fetch,
        clock: () => FAKE_NOW
    });

    return { osu, fetch };
};

// The same fake map under each id.
export const fakeBeatmaps = (
    ids: readonly number[],
    beatmap: FakeOsuBeatmap = {}
): FakeOsuBeatmaps => Object.fromEntries(ids.map((id) => [id, beatmap]));

// Pool metadata on the fake osu!, unpaced: tests do not wait 1.1 s.
export const createFakeMetadata = (beatmaps: FakeOsuBeatmaps = {}) => {
    const { osu, fetch } = createFakeOsu({}, beatmaps);
    const metadata = createPoolMetadata({
        osu,
        pace: (call) => call(),
        clock: () => FAKE_NOW
    });

    return { metadata, fetch };
};
