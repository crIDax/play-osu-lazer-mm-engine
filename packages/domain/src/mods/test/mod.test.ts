import { describe, expect, it } from 'vitest';

import { BLOCKED_MODS, canonicalMods, supportsAttributes } from '../mod';

describe('canonicalMods', () => {
    it('sorts mods and setting names and drops empty settings', () => {
        expect(
            canonicalMods([
                { acronym: 'HR' },
                {
                    acronym: 'DT',
                    settings: { speed_change: 1.2, adjust_pitch: false }
                },
                { acronym: 'HD', settings: {} }
            ])
        ).toEqual([
            {
                acronym: 'DT',
                settings: { adjust_pitch: false, speed_change: 1.2 }
            },
            { acronym: 'HD' },
            { acronym: 'HR' }
        ]);
    });

    it('keeps setting order stable for hashing', () => {
        const [dt] = canonicalMods([
            {
                acronym: 'DT',
                settings: { speed_change: 1.2, adjust_pitch: false }
            }
        ]);
        expect(Object.keys(dt?.settings ?? {})).toEqual([
            'adjust_pitch',
            'speed_change'
        ]);
    });
});

describe('supportsAttributes', () => {
    it.each([
        [[], true],
        [[{ acronym: 'HR' }, { acronym: 'DT' }], true],
        [[{ acronym: 'DT', settings: { speed_change: 1.2 } }], false],
        [[{ acronym: 'DA' }], false]
    ])('%j → %s', (mods, expected) => {
        expect(supportsAttributes(mods)).toBe(expected);
    });
});

describe('BLOCKED_MODS', () => {
    it('blocks automation, stable ScoreV2, key-changing mods and Dual Stages', () => {
        for (const acronym of [
            'RX',
            'AP',
            'AT',
            'CN',
            'SV2',
            'DS',
            '1K',
            '10K'
        ]) {
            expect(BLOCKED_MODS.has(acronym)).toBe(true);
        }
        expect(BLOCKED_MODS.has('CO')).toBe(false);
    });
});
