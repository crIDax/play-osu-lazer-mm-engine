import { describe, expect, it } from 'vitest';

import { offlinePool, pilotPool } from '../../testing';
import { mirrorArchivePools } from '../mirror';
import type { Pool, PoolMap } from '../pool-schema';

const MIRROR = { acronym: 'MR' };

const map = (changes: Partial<PoolMap>): PoolMap => ({
    code: 'NM1',
    beatmapId: 1,
    requiredMods: [],
    allowedMods: [],
    ...changes
});

const poolOf = (maps: PoolMap[], changes: Partial<Pool> = {}): Pool => ({
    ...pilotPool(),
    maps,
    ...changes
});

// legacy/test/editor.test.js: archive optional Mirror.
describe('mirrorArchivePools', () => {
    it('changes only eligible osu! cards and leaves lazer sources alone', () => {
        const ordinary = poolOf(
            [
                map({ code: 'NM1', sectionId: 'n', inheritMods: true }),
                map({
                    code: 'HD1',
                    section: 'HD',
                    requiredMods: [{ acronym: 'HD' }],
                    allowedMods: [{ acronym: 'MR' }]
                }),
                map({
                    code: 'DT1',
                    section: 'DT',
                    requiredMods: [{ acronym: 'DT' }]
                }),
                map({
                    code: 'TB',
                    section: 'TB',
                    requiredMods: [{ acronym: 'HR' }]
                }),
                map({
                    code: 'HR1',
                    section: 'HR',
                    requiredMods: [{ acronym: 'HR' }]
                })
            ],
            {
                id: 'owc',
                name: 'OWC (2019)',
                sections: [
                    {
                        id: 'n',
                        name: 'NM',
                        requiredMods: [],
                        allowedMods: [{ acronym: 'HD' }]
                    }
                ]
            }
        );
        const lazer = { ...pilotPool(), id: 'lga', name: 'LGA (2025)' };
        const mania = offlinePool('mania_4k');
        const source = [ordinary, lazer, mania];

        const { pools, stats } = mirrorArchivePools(source);

        expect(source[0]?.maps[0]?.allowedMods).toEqual([]);
        expect(source[0]?.maps[0]?.inheritMods).toBe(true);
        expect(stats).toEqual({
            eligiblePools: 1,
            excludedLazerPools: 1,
            changedPools: 1,
            changedMaps: 2,
            alreadyMaps: 1,
            conflictMaps: ['owc/TB: обязательный HR или MR']
        });
        expect(pools[0]?.maps[0]).toMatchObject({
            inheritMods: false,
            allowedMods: [{ acronym: 'HD' }, MIRROR]
        });
        expect(pools[0]?.maps[1]?.allowedMods).toEqual([MIRROR]);
        expect(pools[0]?.maps[2]?.allowedMods).toEqual([MIRROR]);
        expect(pools[0]?.maps[3]?.allowedMods).toEqual([]);
        expect(pools[0]?.maps[4]?.allowedMods).toEqual([]);
        expect(pools[1]).toEqual(lazer);
        expect(pools[2]).toEqual(mania);
    });

    it('is idempotent', () => {
        const { pools } = mirrorArchivePools([pilotPool()]);

        expect(mirrorArchivePools(pools).stats).toMatchObject({
            changedMaps: 0,
            changedPools: 0,
            alreadyMaps: 9,
            conflictMaps: []
        });
    });

    it('counts a map with optional Mirror already set and keeps it', () => {
        const done = poolOf([map({ allowedMods: [MIRROR] })]);

        const { pools, stats } = mirrorArchivePools([done]);

        expect(stats).toMatchObject({ alreadyMaps: 1, changedMaps: 0 });
        expect(pools).toEqual([done]);
    });

    it('keeps the other settings of an existing Mirror', () => {
        const { pools } = mirrorArchivePools([
            poolOf([
                map({
                    allowedMods: [
                        { acronym: 'MR', settings: { reflection: 'Both' } }
                    ]
                })
            ])
        ]);

        expect(pools[0]?.maps[0]?.allowedMods).toEqual([MIRROR]);
    });

    it('lets an inheriting map copy the section mods and stop inheriting', () => {
        const { pools } = mirrorArchivePools([
            poolOf([map({ sectionId: 'n', inheritMods: true })], {
                sections: [
                    {
                        id: 'n',
                        name: 'NM',
                        requiredMods: [{ acronym: 'HD' }],
                        allowedMods: [
                            { acronym: 'MR', settings: { reflection: 'Both' } }
                        ]
                    }
                ]
            })
        ]);

        expect(pools[0]?.maps[0]).toMatchObject({
            inheritMods: false,
            requiredMods: [{ acronym: 'HD' }],
            allowedMods: [MIRROR]
        });
    });

    it('reports an inheriting map without its section', () => {
        const { stats } = mirrorArchivePools([
            poolOf([map({ code: 'NM3', sectionId: 'gone', inheritMods: true })])
        ]);

        expect(stats.conflictMaps).toEqual(['pilot/NM3: секция не найдена']);
        expect(stats.changedMaps).toBe(0);
    });

    it('names the section after the map section, then the code without digits', () => {
        const { stats } = mirrorArchivePools([
            poolOf([
                map({ code: 'X1', section: 'DT' }),
                map({ code: 'HD12' }),
                map({ code: 'FM1' }),
                map({ code: 'TB' })
            ])
        ]);

        expect(stats.changedMaps).toBe(3);
    });

    it.each([
        'COE 2023',
        'The LCS Cup',
        'ANZT',
        'LGA',
        'Roundtable EXPO',
        'lazer tournament'
    ])('excludes %s by name', (name) => {
        const { stats } = mirrorArchivePools([poolOf([map({})], { name })]);

        expect(stats).toMatchObject({
            eligiblePools: 0,
            excludedLazerPools: 1,
            changedMaps: 0
        });
    });

    it('excludes a pool by its import tournament', () => {
        const { stats } = mirrorArchivePools([
            poolOf([map({})], { importInfo: { tournament: 'LCS 2025' } })
        ]);

        expect(stats.excludedLazerPools).toBe(1);
    });

    it('does not read a word inside another word as a lazer tournament', () => {
        const { stats } = mirrorArchivePools([
            poolOf([map({})], { name: 'ANZTA Cup' })
        ]);

        expect(stats.eligiblePools).toBe(1);
    });

    it('skips pools of other disciplines', () => {
        const { stats } = mirrorArchivePools([offlinePool('taiko')]);

        expect(stats).toMatchObject({
            eligiblePools: 0,
            excludedLazerPools: 0
        });
    });

    it('counts a pool once however many maps change', () => {
        const { stats } = mirrorArchivePools([pilotPool(), pilotPool()]);

        expect(stats).toMatchObject({ changedPools: 2, changedMaps: 18 });
    });
});
