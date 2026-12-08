import { describe, expect, it } from 'vitest';

import type { Mode } from '../../mode';
import type { ModDefinition, ModSettingDefinition } from '../catalog';
import { MOD_CATALOG } from '../catalog';
import { settingsMismatch } from '../settings-mismatch';

const mod = (acronym: string, settings: Record<string, unknown> = {}) => ({
    acronym,
    settings
});

// A catalog default may be omitted from an APIMod entirely; a number or
// boolean default may also arrive as its string form (float32 noise aside).
const expectDefaultOmittable = ({
    mode,
    entry,
    setting
}: {
    mode: Mode;
    entry: ModDefinition;
    setting: ModSettingDefinition;
}): void => {
    const value = setting.defaultValue ?? (setting.nullable ? null : undefined);
    expect(value).not.toBeUndefined();
    expect(
        settingsMismatch({
            mode,
            actual: mod(entry.acronym),
            expected: mod(entry.acronym, { [setting.name]: value })
        })
    ).toBeNull();
    if (value !== null && ['number', 'boolean'].includes(setting.type)) {
        expect(
            settingsMismatch({
                mode,
                actual: mod(entry.acronym, { [setting.name]: String(value) }),
                expected: mod(entry.acronym, { [setting.name]: value })
            })
        ).toBeNull();
    }
};

// legacy/test/mod-settings.test.js:24-64, assertions unchanged.
describe('settingsMismatch', () => {
    it('reports a mod the ruleset does not have', () => {
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('CO'),
                expected: mod('CO')
            })
        ).toBe('unknown_mod');
    });

    it('all declared enums accept names, numeric JSON and numeric strings, with ruleset isolation', () => {
        const enums: Array<[Mode, string, string, string[]]> = [
            ['osu', 'MR', 'reflection', ['Horizontal', 'Vertical', 'Both']],
            ['osu', 'BR', 'direction', ['Clockwise', 'Counterclockwise']],
            [
                'osu',
                'AD',
                'style',
                [
                    'Linear',
                    'Gravity',
                    'InOut1',
                    'InOut2',
                    'Accelerate1',
                    'Accelerate2',
                    'Accelerate3',
                    'Decelerate1',
                    'Decelerate2',
                    'Decelerate3'
                ]
            ],
            ['mania_4k', 'CO', 'direction', ['AlongScroll', 'AgainstScroll']],
            ['mania_7k', 'CO', 'direction', ['AlongScroll', 'AgainstScroll']],
            ...(['osu', 'taiko', 'catch', 'mania_4k', 'mania_7k'] as const).map(
                (mode): [Mode, string, string, string[]] => [
                    mode,
                    'AC',
                    'accuracy_judge_mode',
                    ['MaximumAchievable', 'Standard']
                ]
            )
        ];
        for (const [mode, acronym, key, names] of enums) {
            for (const [index, name] of names.entries()) {
                for (const value of [name, index, String(index)]) {
                    expect(
                        settingsMismatch({
                            mode,
                            actual: mod(acronym, { [key]: value }),
                            expected: mod(acronym, { [key]: name })
                        })
                    ).toBeNull();
                }
                for (const bad of [
                    99,
                    '99',
                    true,
                    {},
                    names[(index + 1) % names.length]
                ]) {
                    expect(
                        settingsMismatch({
                            mode,
                            actual: mod(acronym, { [key]: bad }),
                            expected: mod(acronym, { [key]: name })
                        })
                    ).toBe(key);
                }
            }
        }
        expect(
            settingsMismatch({
                mode: 'mania_4k',
                actual: mod('MR', { reflection: 2 }),
                expected: mod('MR', { reflection: 'Both' })
            })
        ).toBe('reflection');
    });

    it('all catalog defaults can be omitted by APIMod; float32 noise is distinct from changed settings', () => {
        const modes = ['osu', 'taiko', 'catch', 'mania_4k'] as const;
        let checked = 0;
        for (const ruleset of MOD_CATALOG) {
            for (const entry of ruleset.mods) {
                for (const setting of entry.settings) {
                    expectDefaultOmittable({
                        mode: modes[ruleset.ruleset] as Mode,
                        entry,
                        setting
                    });
                    checked++;
                }
            }
        }
        expect(checked).toBe(149);

        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('RP', { repulsion_strength: Math.fround(0.2) }),
                expected: mod('RP', { repulsion_strength: 0.2 })
            })
        ).toBeNull();
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('RP', { repulsion_strength: 0.25 }),
                expected: mod('RP', { repulsion_strength: 0.2 })
            })
        ).toBe('repulsion_strength');
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('WG', { strength: 5 * Math.fround(0.1) }),
                expected: mod('WG', { strength: 0.5 })
            })
        ).toBeNull();
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('WG', { strength: 0.6 }),
                expected: mod('WG', { strength: 0.5 })
            })
        ).toBe('strength');
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('DT', { speed_change: 1.400_000_01 }),
                expected: mod('DT', { speed_change: 1.4 })
            })
        ).toBe('speed_change');
        for (const bad of ['', true, Number.NaN, Infinity, 'NaN', {}, null]) {
            expect(
                settingsMismatch({
                    mode: 'osu',
                    actual: mod('DT', { speed_change: bad }),
                    expected: mod('DT', { speed_change: 1.4 })
                })
            ).toBe('speed_change');
        }
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('HD', { only_fade_approach_circles: 'false' }),
                expected: mod('HD')
            })
        ).toBeNull();
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('HD', { only_fade_approach_circles: 'true' }),
                expected: mod('HD')
            })
        ).toBe('only_fade_approach_circles');
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('DA'),
                expected: mod('DA', { overall_difficulty: 8 })
            })
        ).toBe('overall_difficulty');
    });

    it('required defaults remain locked, optional customizations and generated seeds remain valid', () => {
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('DT', { speed_change: 1.2 }),
                expected: mod('DT')
            })
        ).toBe('speed_change');
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('HD', { only_fade_approach_circles: true }),
                expected: mod('HD'),
                explicitOnly: true
            })
        ).toBeNull();
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('HD', { only_fade_approach_circles: true }),
                expected: mod('HD', { only_fade_approach_circles: false }),
                explicitOnly: true
            })
        ).toBe('only_fade_approach_circles');
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('RD', { seed: 123 }),
                expected: mod('RD'),
                generatedSeed: true
            })
        ).toBeNull();
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('RD', { seed: 123 }),
                expected: mod('RD', { seed: 456 }),
                generatedSeed: true
            })
        ).toBe('seed');
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('RD', { seed: 'bad' }),
                expected: mod('RD'),
                generatedSeed: true
            })
        ).toBe('seed');
        expect(
            settingsMismatch({
                mode: 'osu',
                actual: mod('HD', { unknown: true }),
                expected: mod('HD')
            })
        ).toBe('unknown');
    });
});
