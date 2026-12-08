import { describe, expect, it } from 'vitest';

import { pilotPool } from '../../testing';
import { unlockMirrorVariants } from '../mirror-variants';
import type { PoolDraft } from '../pool-schema';

const BOTH = { acronym: 'MR', settings: { reflection: 'Both' } };

describe('unlockMirrorVariants', () => {
    it('removes Both everywhere except mandatory HR Mirror', () => {
        const source = pilotPool();
        source.sections = [
            { id: 'nm', name: 'NM', requiredMods: [], allowedMods: [BOTH] },
            { id: 'hr', name: 'HR', requiredMods: [BOTH], allowedMods: [] }
        ];
        source.maps[0]!.sectionId = 'nm';
        source.maps[0]!.inheritMods = true;
        source.maps[1]!.sectionId = 'nm';
        source.maps[1]!.inheritMods = true;
        source.maps[2]!.allowedMods = [
            { acronym: 'MR', settings: { reflection: 'Both' } },
            { acronym: 'HD' },
            { acronym: 'MR', settings: { reflection: 'Both' } }
        ];
        source.maps[3]!.requiredMods = [BOTH];
        source.maps[3]!.section = 'HR';
        source.maps[4]!.requiredMods = [BOTH];
        source.maps[5]!.section = 'HR';
        source.maps[5]!.allowedMods = [BOTH];
        source.maps[6]!.sectionId = 'hr';
        source.maps[6]!.inheritMods = true;
        source.maps[7]!.code = 'HR1';
        source.maps[7]!.requiredMods = [BOTH];
        const result = unlockMirrorVariants(source);

        expect(result.pool.sections?.[0]?.allowedMods).toEqual([
            { acronym: 'MR' }
        ]);
        expect(result.pool.maps[2]?.allowedMods).toEqual([
            { acronym: 'MR' },
            { acronym: 'HD' },
            { acronym: 'MR' }
        ]);
        expect(result.pool.maps[3]?.requiredMods).toEqual([BOTH]);
        expect(result.pool.maps[4]?.requiredMods).toEqual([{ acronym: 'MR' }]);
        expect(result.pool.maps[5]?.allowedMods).toEqual([{ acronym: 'MR' }]);
        expect(result.pool.sections?.[1]?.requiredMods).toEqual([BOTH]);
        expect(result.pool.maps[7]?.requiredMods).toEqual([BOTH]);
        expect(result.edits).toMatchObject([
            {
                location: 'section',
                id: 'nm',
                maps: [{ index: 0 }, { index: 1 }]
            },
            { location: 'map', id: '2', maps: [{ index: 2 }] },
            { location: 'map', id: '4', maps: [{ index: 4 }] },
            { location: 'map', id: '5', maps: [{ index: 5 }] }
        ]);
        expect(result.skips).toMatchObject([
            { location: 'section', id: 'hr', maps: [{ index: 6 }] },
            { location: 'map', id: '3', reason: 'required-mr' },
            { location: 'map', id: '7', reason: 'required-mr' }
        ]);
        expect(source.sections?.[0]?.allowedMods).toEqual([BOTH]);
        expect(unlockMirrorVariants(result.pool).edits).toEqual([]);
    });

    it('unlocks optional lazer Mirror and incomplete manual drafts', () => {
        const lazer = pilotPool();
        lazer.name = 'LGA 2025';
        lazer.maps[0]!.allowedMods = [BOTH];
        const changedLazer = unlockMirrorVariants(lazer);
        expect(changedLazer.pool.maps[0]?.allowedMods).toEqual([
            { acronym: 'MR' }
        ]);
        expect(changedLazer.edits).toHaveLength(1);
        expect(changedLazer.skips).toEqual([]);

        const manual: PoolDraft = {
            id: 'manual',
            name: 'Manual',
            mode: 'osu',
            maps: [{ code: 'NM1', allowedMods: [BOTH] }, { code: 'NM2' }]
        };
        const changed = unlockMirrorVariants(manual);
        expect(changed.pool.maps).toEqual([
            { code: 'NM1', allowedMods: [{ acronym: 'MR' }] },
            { code: 'NM2' }
        ]);
    });
});
