import {
    type BeatmapAttributes,
    type BeatmapMetadata,
    MAX_POOL_MAPS,
    METADATA_COUNT,
    ensure,
    parseBeatmapId
} from '@lazer-mm/domain';

import type { Clock } from '../clock';
import type { Pace } from '../pacer';
import type { AttributesRequest, OsuBeatmap, OsuClient } from './client';
import { metadataFromApi } from './metadata-from-api';

// legacy/editor-server.js pacedApi: one osu! request per 1.1 s at most.
export const METADATA_PACE_MS = 1100;
// legacy: maps and attributes are reused for an hour.
const CACHE_MS = 60 * 60 * 1000;

export interface PoolMetadata {
    // One map; a fresh cached copy when there is one.
    beatmap: (beatmapId: number) => Promise<BeatmapMetadata>;
    // 1–50 ids or links, deduplicated; maps osu! does not know are left
    // out. One osu! request for the missing ones.
    batch: (references: readonly unknown[]) => Promise<BeatmapMetadata[]>;
    attributes: (
        beatmapId: number,
        request: AttributesRequest
    ) => Promise<BeatmapAttributes>;
}

interface PoolMetadataOptions {
    // The process's only osu! client (R-H).
    osu: OsuClient;
    pace: Pace;
    clock: Clock;
}

interface Cached<T> {
    value: T;
    at: number;
}

// legacy/editor-server.js metadata(), metadataBatch() and attributes().
// Answers are copies: a caller may mutate them (verifyPool does).
export const createPoolMetadata = ({
    osu,
    pace,
    clock
}: PoolMetadataOptions): PoolMetadata => {
    // ponytail: unbounded like the MVP's caches; an LRU once editors look
    // up thousands of maps between restarts.
    const maps = new Map<number, Cached<BeatmapMetadata>>();
    const attributes = new Map<string, Cached<BeatmapAttributes>>();
    const fresh = <T>(entry: Cached<T> | undefined): entry is Cached<T> =>
        entry !== undefined && clock().getTime() - entry.at < CACHE_MS;
    const remember = (answer: OsuBeatmap) => {
        const now = clock();
        const value = metadataFromApi(answer, now);
        maps.set(answer.id, { value, at: now.getTime() });

        return value;
    };

    return {
        beatmap: async (beatmapId) => {
            const cached = maps.get(beatmapId);
            if (fresh(cached)) {
                return structuredClone(cached.value);
            }
            const answer = await pace(() => osu.beatmap(beatmapId));

            return structuredClone(remember(answer));
        },
        batch: async (references) => {
            ensure(
                references.length > 0 && references.length <= MAX_POOL_MAPS,
                METADATA_COUNT
            );
            const ids = [
                ...new Set(
                    references.map((reference) => parseBeatmapId(reference))
                )
            ];
            const missing = ids.filter((id) => !fresh(maps.get(id)));
            if (missing.length > 0) {
                const answers = await pace(() => osu.beatmaps(missing));
                for (const id of missing) {
                    maps.delete(id);
                }
                for (const answer of answers) {
                    if (missing.includes(answer.id)) {
                        remember(answer);
                    }
                }
            }

            return ids.flatMap((id) => {
                const cached = maps.get(id);

                return cached === undefined
                    ? []
                    : [structuredClone(cached.value)];
            });
        },
        attributes: async (beatmapId, request) => {
            const key = JSON.stringify([beatmapId, request]);
            const cached = attributes.get(key);
            if (fresh(cached)) {
                return structuredClone(cached.value);
            }
            const value = await pace(() =>
                osu.beatmapAttributes(beatmapId, request)
            );
            attributes.set(key, { value, at: clock().getTime() });

            return structuredClone(value);
        }
    };
};
