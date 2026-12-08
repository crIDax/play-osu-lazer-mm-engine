import { describe, expect, it } from 'vitest';

import {
    formatDuration,
    formatNumber,
    modSummary,
    statColumns,
    statValue
} from '../map-stats';

// legacy/test/editor.test.js:100-102, converted to the new call shapes.
describe('legacy formatting and column checks', () => {
    it('formats a duration', () => {
        expect(formatDuration(59.8)).toBe('1:00');
    });

    it('shows a catch-convert star rating as unknown', () => {
        expect(
            statValue({
                pool: { mode: 'catch' },
                map: { nativeRuleset: 0, starRatingNM: 6 },
                key: 'star'
            })
        ).toBe('—');
    });

    it('lists keys only for mania', () => {
        expect(statColumns('mania_4k')).toContain('keys');
    });

    it('drops AR from mania columns', () => {
        expect(statColumns('mania_7k')).not.toContain('ar');
    });

    it('drops CS from taiko columns', () => {
        expect(statColumns('taiko')).not.toContain('cs');
    });
});

// legacy/test/editor.test.js:105-121, assertions unchanged.
describe('fixed HR and DT display effective stats without uncapped HR approach rate', () => {
    const base = {
        beatmapId: 123,
        starRatingNM: 5,
        lengthSeconds: 180,
        stats: { bpm: 200, hitLength: 150, cs: 4, ar: 9.2, od: 8, hp: 6 },
        requiredMods: [{ acronym: 'HR' }]
    };
    const pool = { mode: 'osu' as const, sections: [] };

    it('caps HR-adjusted AR, CS, OD and HP', () => {
        expect(statValue({ pool, map: base, key: 'ar' })).toBe('10');
        expect(statValue({ pool, map: base, key: 'cs' })).toBe('5.2');
        expect(statValue({ pool, map: base, key: 'od' })).toBe('10');
        expect(statValue({ pool, map: base, key: 'hp' })).toBe('8.4');
    });

    it('applies the DT rate to BPM and length', () => {
        const dt = { ...base, requiredMods: [{ acronym: 'DT' }] };
        expect(statValue({ pool, map: dt, key: 'bpm' })).toBe('300');
        expect(statValue({ pool, map: dt, key: 'length' })).toBe('1:40');
        expect(statValue({ pool, map: dt, key: 'ar' })).toBe('10.5');
    });

    it('applies the speed change after HR reaches its cap', () => {
        expect(
            statValue({
                pool,
                map: {
                    ...base,
                    requiredMods: [{ acronym: 'HR' }, { acronym: 'DT' }]
                },
                key: 'ar'
            })
        ).toBe('11');
    });

    it('resolves a section-inherited mod set', () => {
        const section = {
            id: 'hr',
            name: 'HR',
            requiredMods: [{ acronym: 'HR' }],
            allowedMods: []
        };
        expect(
            statValue({
                pool: { ...pool, sections: [section] },
                map: {
                    ...base,
                    sectionId: 'hr',
                    inheritMods: true,
                    requiredMods: []
                },
                key: 'ar'
            })
        ).toBe('10');
    });

    it('preserves real-time hit windows across the mania rate change', () => {
        const dt = { ...base, requiredMods: [{ acronym: 'DT' }] };
        expect(
            statValue({
                pool: { mode: 'mania_4k', sections: [] },
                map: dt,
                key: 'od'
            })
        ).toBe('8');
    });

    it('leaves taiko OD untouched by HR', () => {
        expect(
            statValue({
                pool: { mode: 'taiko', sections: [] },
                map: base,
                key: 'od'
            })
        ).toBe('10');
    });

    it('lets DA override AR and OD outright', () => {
        const adjusted = {
            ...base,
            requiredMods: [
                {
                    acronym: 'DA',
                    settings: { approach_rate: 8, overall_difficulty: 9.5 }
                }
            ]
        };
        expect(statValue({ pool, map: adjusted, key: 'ar' })).toBe('8');
        expect(statValue({ pool, map: adjusted, key: 'od' })).toBe('9.5');
    });
});

describe('statColumns', () => {
    it.each([
        ['osu', ['star', 'bpm', 'length', 'cs', 'ar', 'od', 'hp']],
        ['catch', ['star', 'bpm', 'length', 'cs', 'ar', 'hp']],
        ['taiko', ['star', 'bpm', 'length', 'od', 'hp', 'objects']],
        ['mania_4k', ['star', 'bpm', 'length', 'keys', 'od', 'hp', 'objects']]
    ] as const)('%s', (mode, keys) => {
        expect(statColumns(mode)).toEqual(keys);
    });
});

describe('statValue extras for the map card', () => {
    const pool = { mode: 'osu' as const, sections: [] };
    const map = {
        lengthSeconds: 180,
        stats: { maxCombo: 1234 },
        requiredMods: [{ acronym: 'DT' }]
    };

    it('shows the full length at the mod rate', () => {
        expect(statValue({ pool, map, key: 'fullLength' })).toBe('2:00');
    });

    it('shows max combo as an integer', () => {
        expect(statValue({ pool, map, key: 'maxCombo' })).toBe('1234');
    });
});

describe('formatters', () => {
    it.each([
        { value: 4.789, digits: 2, text: '4.79' },
        { value: 8, digits: 1, text: '8' },
        { value: null, digits: 1, text: '—' },
        { value: Number.POSITIVE_INFINITY, digits: 1, text: '—' }
    ])('formatNumber($value, $digits) = $text', ({ value, digits, text }) => {
        expect(formatNumber(value, digits)).toBe(text);
    });

    it('summarises required and free mods', () => {
        // eslint-disable-next-line unicorn/no-useless-undefined -- brief's verbatim case: modSummary(undefined), the "no mods yet" state.
        expect(modSummary(undefined)).toBe('NM');
        expect(
            modSummary({
                requiredMods: [
                    { acronym: 'DT', settings: { speed_change: 1.2 } }
                ]
            })
        ).toBe('DT*');
        expect(
            modSummary({
                requiredMods: [{ acronym: 'HD' }, { acronym: 'HR' }],
                allowedMods: [{ acronym: 'EZ' }, { acronym: 'FL' }]
            })
        ).toBe('HD+HR / FM: EZ+FL');
    });
});
