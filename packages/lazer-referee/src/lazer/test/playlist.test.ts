import { describe, expect, it } from 'vitest';

import { offlinePool } from '@lazer-mm/domain/testing';

import { planPlaylist } from '../playlist';
import { matchesPlaylistMap } from '../playlist-evidence';

describe('planPlaylist', () => {
    it('selects the automatic TB at 3:3 after six ordinary picks without inventing a seventh pick', () => {
        const picks = ['NM3', 'NM4', 'NM5', 'NM6', 'NM7', 'NM8'];
        const input: Parameters<typeof planPlaylist>[0] = {
            mode: 'osu',
            pool: offlinePool(),
            current: 'TB',
            bans: ['NM1', 'NM2'],
            picks,
            score: [3, 3],
            attempts: picks.map((map, index) => ({
                map,
                tie: false,
                playlistId: index + 101
            }))
        };
        const before = structuredClone(input);
        expect(planPlaylist(input).map(({ code }) => code)).toEqual(['TB']);
        expect(input).toEqual(before);
        expect(input.picks).not.toContain('TB');
    });

    it('still rejects an ordinary current map that differs from the last pick even at 3:3', () => {
        expect(() =>
            planPlaylist({
                mode: 'osu',
                pool: offlinePool(),
                current: 'NM3',
                bans: [],
                picks: ['NM4'],
                score: [3, 3],
                attempts: []
            })
        ).toThrow(/последним выбором/);
    });

    it.each([{ score: [2, 3] }, { score: [3, 2] }, { score: [4, 3] }] as const)(
        'refuses an automatic TB outside 3:3 at $score',
        ({ score }) =>
            expect(() =>
                planPlaylist({
                    mode: 'osu',
                    pool: offlinePool(),
                    current: 'TB',
                    bans: ['NM1', 'NM2'],
                    picks: ['NM3', 'NM4', 'NM5', 'NM6', 'NM7', 'NM8'],
                    score,
                    attempts: []
                })
            ).toThrow(/3:3/)
    );

    it('puts the selected map first and excludes bans and consumed non-ties', () => {
        const pool = offlinePool();
        const result = planPlaylist({
            mode: 'osu',
            pool,
            current: 'NM4',
            bans: ['NM2'],
            picks: ['NM4'],
            score: [2, 1],
            attempts: [{ map: 'NM1', tie: false, playlistId: 77 }]
        });

        expect(result.map(({ code }) => code)).toEqual([
            'NM4',
            'NM3',
            'NM5',
            'NM6',
            'NM7',
            'NM8'
        ]);
    });

    it('allows a tie to replay its map but allocates the new attempt elsewhere', () => {
        const result = planPlaylist({
            mode: 'osu',
            pool: offlinePool(),
            current: 'NM1',
            bans: [],
            picks: ['NM1'],
            score: [1, 1],
            attempts: [{ map: 'NM1', tie: true, playlistId: 77 }]
        });

        expect(result[0]?.code).toBe('NM1');
        expect(result).toHaveLength(8);
    });

    it('allows a selected tiebreaker only at 3:3 and caps the playlist at 50 maps', () => {
        expect(() =>
            planPlaylist({
                mode: 'osu',
                pool: offlinePool(),
                current: 'TB',
                bans: [],
                picks: ['TB'],
                score: [2, 3],
                attempts: []
            })
        ).toThrow(/3:3/);
        expect(() =>
            planPlaylist({
                mode: 'osu',
                pool: {
                    ...offlinePool(),
                    maps: Array.from({ length: 51 }, (_, index) => ({
                        ...offlinePool().maps[0]!,
                        code: `NM${index}`,
                        beatmapId: index + 1
                    }))
                },
                current: 'NM0',
                bans: [],
                picks: ['NM0'],
                score: [0, 0],
                attempts: []
            })
        ).toThrow(/50/);
    });

    it('omits unselected TB until 3:3, with or without a current map', () => {
        for (const current of [null, 'NM1']) {
            const regular = planPlaylist({
                mode: 'osu',
                pool: offlinePool(),
                current,
                bans: [],
                picks: current ? [current] : [],
                score: [2, 1],
                attempts: []
            });
            expect(regular.some(({ tb }) => tb)).toBe(false);

            const tiebreak = planPlaylist({
                mode: 'osu',
                pool: offlinePool(),
                current,
                bans: [],
                picks: current ? [current] : [],
                score: [3, 3],
                attempts: []
            });
            expect(tiebreak.some(({ tb }) => tb)).toBe(true);
        }
    });

    it('excludes prior picks while retaining the current pick', () => {
        const result = planPlaylist({
            mode: 'osu',
            pool: offlinePool(),
            current: 'NM2',
            bans: [],
            picks: ['NM1', 'NM2'],
            score: [0, 0],
            attempts: []
        });

        expect(result.map(({ code }) => code)).toEqual([
            'NM2',
            'NM3',
            'NM4',
            'NM5',
            'NM6',
            'NM7',
            'NM8'
        ]);
    });
});

describe('matchesPlaylistMap', () => {
    it('accepts the hub default encoding of unrestricted optional Mirror', () => {
        const map = offlinePool('osu').maps[0]!;
        map.allowedMods = [{ acronym: 'MR' }];
        const item = {
            id: 1,
            beatmap_id: map.beatmapId,
            ruleset_id: 0,
            freestyle: false,
            required_mods: map.requiredMods,
            allowed_mods: [
                { acronym: 'MR', settings: { reflection: 'Horizontal' } }
            ]
        };
        expect(matchesPlaylistMap({ item, map, mode: 'osu' })).toBe(true);
        item.allowed_mods[0]!.settings.reflection = 'Vertical';
        expect(matchesPlaylistMap({ item, map, mode: 'osu' })).toBe(false);
    });
});
