import { z } from 'zod';

import {
    type BeatmapAttributes,
    type Mod,
    type Mode,
    beatmapAttributesSchema,
    countryCodeSchema,
    ensure,
    maniaKeys
} from '@lazer-mm/domain';

import { createOsuApi } from './api';
import { type OsuAuth, type OsuAuthOptions, createOsuAuth } from './auth';
import {
    type OsuMultiplayerRoom,
    type OsuPlaylistScore,
    createOsuMultiplayerReader
} from './multiplayer-reader';

// osu! API ruleset names; both mania ladders read the mania profile.
const RULESET_PATHS: Readonly<Record<Mode, string>> = {
    osu: 'osu',
    taiko: 'taiko',
    catch: 'fruits',
    mania_4k: 'mania',
    mania_7k: 'mania'
};

const rankSchema = z.number().int().positive().nullish();
const ppSchema = z.number().nonnegative().nullish();

// The fields engine reads from GET /users/:id/:ruleset.
const userAnswerSchema = z.object({
    id: z.number().int(),
    username: z.string().min(1),
    country_code: z.unknown().optional(),
    join_date: z.iso.datetime({ offset: true }).nullish(),
    location: z.string().nullish(),
    statistics: z
        .object({
            global_rank: rankSchema,
            pp: ppSchema,
            // mania only: one entry per key count, variant '4k' or '7k'
            variants: z
                .array(
                    z.object({
                        variant: z.string(),
                        global_rank: rankSchema,
                        pp: ppSchema
                    })
                )
                .nullish()
        })
        .nullish()
});

type UserAnswer = z.infer<typeof userAnswerSchema>;

const optionalNumber = z.number().nullish();
const optionalText = z.string().nullish();

// The fields metadataFromApi reads from GET /beatmaps/:id.
const beatmapAnswerSchema = z.object({
    id: z.number().int(),
    mode_int: z.number().int(),
    version: z.string(),
    checksum: optionalText,
    beatmapset_id: optionalNumber,
    status: optionalText,
    difficulty_rating: optionalNumber,
    total_length: optionalNumber,
    hit_length: optionalNumber,
    bpm: optionalNumber,
    cs: optionalNumber,
    ar: optionalNumber,
    accuracy: optionalNumber,
    drain: optionalNumber,
    count_circles: optionalNumber,
    count_sliders: optionalNumber,
    count_spinners: optionalNumber,
    max_combo: optionalNumber,
    owners: z.array(z.object({ username: optionalText })).nullish(),
    beatmapset: z
        .object({
            id: optionalNumber,
            artist: optionalText,
            title: optionalText,
            creator: optionalText,
            status: optionalText,
            availability: z
                .object({ download_disabled: z.boolean().nullish() })
                .nullish(),
            covers: z.record(z.string(), z.unknown()).nullish()
        })
        .nullish()
});

// Entries are checked one by one: an unreadable map is left out.
const beatmapListSchema = z.object({ beatmaps: z.array(z.unknown()) });

const attributesAnswerSchema = z.object({
    attributes: beatmapAttributesSchema
});

export type OsuBeatmap = z.infer<typeof beatmapAnswerSchema>;

export interface AttributesRequest {
    // RULESET_BY_MODE of the pool's mode
    rulesetId: number;
    mods: Mod[];
}

export interface OsuUser {
    username: string;
    countryCode: string | null;
    location: string | null;
    // Global rank on this mode's ladder; null when unranked.
    globalRank: number | null;
    // Bancho performance points on this mode's ladder; null when unavailable.
    pp?: number | null;
    // osu! account creation timestamp (`join_date`); null when unavailable.
    joinedAt?: Date | null;
}

export interface OsuClient {
    user: (osuId: number, mode: Mode) => Promise<OsuUser>;
    // GET /beatmaps/:id
    beatmap: (beatmapId: number) => Promise<OsuBeatmap>;
    // GET /beatmaps?ids[]=: up to 50 ids; unknown maps are left out.
    beatmaps: (beatmapIds: readonly number[]) => Promise<OsuBeatmap[]>;
    // POST /beatmaps/:id/attributes
    beatmapAttributes: (
        beatmapId: number,
        request: AttributesRequest
    ) => Promise<BeatmapAttributes>;
    getRoom?: (roomId: number) => Promise<OsuMultiplayerRoom>;
    getPlaylistScores?: (
        roomId: number,
        playlistItemId: number
    ) => Promise<OsuPlaylistScore[]>;
}

const globalRank = (answer: UserAnswer, mode: Mode) => {
    const keys = maniaKeys(mode);
    const rank =
        keys === undefined
            ? answer.statistics?.global_rank
            : answer.statistics?.variants?.find(
                  ({ variant }) => variant === `${keys}k`
              )?.global_rank;

    return rank ?? null;
};

const userPp = (answer: UserAnswer, mode: Mode) => {
    const keys = maniaKeys(mode);
    const pp =
        keys === undefined
            ? answer.statistics?.pp
            : (answer.statistics?.variants?.find(
                  ({ variant }) => variant === `${keys}k`
              )?.pp ?? answer.statistics?.pp);

    return pp ?? null;
};

// legacy/lazer.js api() and user(). Engine holds the only osu! credentials.
export const createOsuClient = (
    options: OsuAuthOptions & { auth?: Pick<OsuAuth, 'token'> }
): OsuClient & ReturnType<typeof createOsuMultiplayerReader> => {
    const auth = options.auth ?? createOsuAuth(options);
    const osuApi = createOsuApi({
        auth,
        fetch: options.fetch,
        signal: options.signal
    });
    const { request: api } = osuApi;

    return {
        ...createOsuMultiplayerReader({ api: osuApi }),
        user: async (osuId, mode) => {
            const route = `/users/${osuId}/${RULESET_PATHS[mode]}`;
            const answer = userAnswerSchema.parse(await api(route));
            // osu! falls back to a username lookup when no account has this
            // id; usernames can be all digits. Refused like a missing id.
            ensure(answer.id === osuId, `osu! API HTTP 404 (${route})`);

            const country = countryCodeSchema.safeParse(answer.country_code);
            return {
                username: answer.username,
                countryCode: country.success ? country.data : null,
                location: answer.location ?? null,
                globalRank: globalRank(answer, mode),
                pp: userPp(answer, mode),
                joinedAt: answer.join_date ? new Date(answer.join_date) : null
            };
        },
        beatmap: async (beatmapId) => {
            const answer = beatmapAnswerSchema.safeParse(
                await api(`/beatmaps/${beatmapId}`)
            );
            ensure(
                answer.success && answer.data.id === beatmapId,
                'API вернул другую карту.'
            );

            return answer.data;
        },
        beatmaps: async (beatmapIds) => {
            const query = beatmapIds.map((id) => `ids[]=${id}`).join('&');
            const answer = beatmapListSchema.safeParse(
                await api(`/beatmaps?${query}`)
            );
            ensure(answer.success, 'API не вернул список карт.');

            return answer.data.beatmaps.flatMap((entry) => {
                const beatmap = beatmapAnswerSchema.safeParse(entry);

                return beatmap.success ? [beatmap.data] : [];
            });
        },
        beatmapAttributes: async (beatmapId, { rulesetId, mods }) => {
            const answer = attributesAnswerSchema.safeParse(
                await api(`/beatmaps/${beatmapId}/attributes`, {
                    method: 'POST',
                    body: { ruleset_id: rulesetId, mods }
                })
            );
            ensure(answer.success, 'API не вернул сложность карты.');

            return answer.data.attributes;
        }
    };
};
