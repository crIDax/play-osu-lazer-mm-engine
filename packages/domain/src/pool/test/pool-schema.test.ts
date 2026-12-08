import { describe, expect, it } from 'vitest';

import { MODES } from '../../mode';
import { offlinePool } from '../../testing';
import {
    beatmapMetadataSchema,
    poolDraftSchema,
    poolSchema
} from '../pool-schema';

describe('poolSchema', () => {
    it.each(MODES)('accepts the offline %s fixture', (mode) => {
        expect(poolSchema.parse(offlinePool(mode))).toEqual(offlinePool(mode));
    });

    it('rejects an unknown mode', () => {
        const result = poolSchema.safeParse({
            ...offlinePool(),
            mode: 'mania'
        });
        expect(result.success).toBe(false);
    });

    it('rejects a beatmap link where a saved pool needs an ID', () => {
        const pool = offlinePool();
        const maps = [{ ...pool.maps[0], beatmapId: 'https://osu.ppy.sh/b/1' }];
        expect(poolSchema.safeParse({ ...pool, maps }).success).toBe(false);
    });

    // legacy/editor/app.js:81 shows these as «Исходные данные карты».
    it('keeps the archive import trace of a map', () => {
        const pool = offlinePool();
        const trace = {
            sourceRow: 12,
            sourceTab: 'Qualifiers',
            sourceModsText: 'HDHR',
            sourceCells: ['NM1', '1234567', 'Artist - Title [Diff]'],
            sourceMap: { url: 'https://osu.ppy.sh/b/1234567', stars: 5.2 },
            sourcePlaylist: 'Lazer round',
            sourcePlaylistMods: { settings: ['MR'] },
            sourceSection: 'NM',
            sourceUrl: 'https://example.invalid/pool',
            sourceRuleset: 'catch',
            convert: null,
            sourceStageId: 1
        };
        const maps = [{ ...pool.maps[0], ...trace }, ...pool.maps.slice(1)];

        expect(poolSchema.parse({ ...pool, maps }).maps[0]).toMatchObject(
            trace
        );
    });
});

describe('importInfo', () => {
    it('reads the tournament and keeps keys it does not know', () => {
        const importInfo = {
            reviewed: true,
            tournament: 'OWC 2019',
            audit: { rows: 3 }
        };

        expect(
            poolSchema.parse({ ...offlinePool(), importInfo }).importInfo
        ).toEqual(importInfo);
    });

    it('still checks the keys it knows', () => {
        expect(
            poolSchema.safeParse({
                ...offlinePool(),
                importInfo: { tournament: 7 }
            }).success
        ).toBe(false);
    });
});

describe('poolDraftSchema', () => {
    it('accepts a link, a map without mods and a section without mods', () => {
        const result = poolDraftSchema.safeParse({
            id: 'draft',
            name: 'Draft',
            mode: 'osu',
            sections: [{ id: 's1', name: 'NM' }],
            maps: [
                {
                    code: 'NM1',
                    beatmapId: 'https://osu.ppy.sh/b/1',
                    sectionId: 's1'
                }
            ]
        });
        expect(result.success).toBe(true);
    });
});

describe('beatmapMetadataSchema', () => {
    // Everything metadataFromApi writes; prepareDraft drops these (but the
    // id) from a client draft, so a new field here is a trust decision.
    it('holds exactly the fields the osu! API fills', () => {
        expect(Object.keys(beatmapMetadataSchema.shape).toSorted()).toEqual([
            'artist',
            'beatmapId',
            'beatmapsetId',
            'checksum',
            'coverUrl',
            'keys',
            'lengthSeconds',
            'mapper',
            'nativeRuleset',
            'songTitle',
            'starRatingNM',
            'stats',
            'status',
            'thumbnailUrl',
            'title',
            'verifiedAt',
            'version'
        ]);
    });

    it('reads a map of the offline fixture', () => {
        const [map] = offlinePool().maps;

        expect(beatmapMetadataSchema.parse(map)).toEqual({
            beatmapId: 100,
            nativeRuleset: 0
        });
    });
});
