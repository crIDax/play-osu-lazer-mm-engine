import { describe, expect, it } from 'vitest';

import type { Mode } from '../../mode';
import { MODES } from '../../mode';
import type { Mod } from '../../mods';
import { offlinePool, pilotPool } from '../../testing';
import { editablePool, materializePool } from '../editing';
import type { Pool } from '../pool-schema';
import {
    isPoolAvailable,
    poolProblems,
    validateMods,
    validatePool
} from '../validation';

// legacy/test/editor.test.js:21-23: custom section name and mods, one map
// inheriting them, one map with its own required mod.
function readyPool(): Pool {
    const draft = editablePool(pilotPool());
    const [section] = draft.sections;
    if (!section) throw new Error('fixture has sections');
    section.name = 'Любая секция / RC & LN';
    section.requiredMods = [{ acronym: 'DT', settings: { speed_change: 1.2 } }];
    const [first, second] = draft.maps;
    if (!first || !second) throw new Error('fixture has maps');
    first.inheritMods = true;
    second.requiredMods = [{ acronym: 'HD' }];
    return materializePool(draft);
}

// legacy/test/mod-settings.test.js:8.
const mod = (acronym: string, settings: Mod['settings'] = {}): Mod => ({
    acronym,
    settings
});

// legacy/test/mod-settings.test.js:67.
const validate = ({
    mode,
    acronym,
    settings
}: {
    mode: Mode;
    acronym: string;
    settings?: Mod['settings'];
}) =>
    validateMods({
        mode,
        maps: [
            {
                code: 'X',
                requiredMods: [mod(acronym, settings)],
                allowedMods: []
            }
        ]
    });

describe('validatePool', () => {
    // legacy/test/mm.test.js:66.
    it('accepts the fixture pool for every mode', () => {
        for (const mode of MODES) {
            expect(validatePool(offlinePool(mode)).mode).toBe(mode);
        }
    });

    // legacy/test/mm.test.js:67-68.
    it('rejects a converted map outside catch without a source pool reference', () => {
        const pool = offlinePool('catch');
        const [map] = pool.maps;
        if (!map) throw new Error('fixture has maps');
        map.nativeRuleset = 0;
        expect(() => validatePool(pool)).toThrow(/Конверт/);
        map.originalPool = 'Original cup pool sheet';
        expect(() => validatePool(pool)).not.toThrow();
    });

    // legacy/test/mm.test.js:69.
    it('rejects a converted map in a mode other than catch', () => {
        const taiko = offlinePool('taiko');
        const [map] = taiko.maps;
        if (!map) throw new Error('fixture has maps');
        map.nativeRuleset = 0;
        expect(() => validatePool(taiko)).toThrow(/Конверт/);
    });

    // legacy/test/mm.test.js:70.
    it('rejects a mania map with the wrong key count', () => {
        const mania = offlinePool('mania_4k');
        const [map] = mania.maps;
        if (!map) throw new Error('fixture has maps');
        map.keys = 7;
        expect(() => validatePool(mania)).toThrow(/клавиш/);
    });

    // legacy/test/mm.test.js:71.
    it('rejects a required NF', () => {
        const pool = offlinePool();
        const [map] = pool.maps;
        if (!map) throw new Error('fixture has maps');
        map.requiredMods = [{ acronym: 'NF' }];
        expect(() => validatePool(pool)).toThrow(/NF/);
    });

    // legacy/test/mm.test.js:72.
    it('rejects duplicate beatmaps', () => {
        const pool = offlinePool();
        const [first, second] = pool.maps;
        if (!first || !second) throw new Error('fixture has maps');
        first.beatmapId = second.beatmapId;
        expect(() => validatePool(pool)).toThrow(/Повторяющиеся карты/);
    });
});

describe('validateMods', () => {
    // legacy/test/editor.test.js:23-24.
    it('validates a materialized pool and inherits section mods', () => {
        const ready = readyPool();
        expect(() => validatePool(ready)).not.toThrow();
        expect(() => validateMods(ready)).not.toThrow();
        const [first, second] = ready.maps;
        if (!first || !second) throw new Error('fixture has maps');
        expect(first.section).toBe('Любая секция / RC & LN');
        expect(first.requiredMods[0]?.settings?.speed_change).toBeCloseTo(1.2);
        expect(second.requiredMods[0]?.acronym).toBe('HD');
    });

    // legacy/test/editor.test.js:25.
    it('rejects a setting outside its range', () => {
        const ready = readyPool();
        const [first] = ready.maps;
        if (!first) throw new Error('fixture has maps');
        const mod = first.requiredMods[0];
        if (!mod?.settings) throw new Error('fixture mod has settings');
        mod.settings.speed_change = 8;
        expect(() => validateMods(ready)).toThrow(/диапазона/);
    });

    // legacy/test/editor.test.js:26.
    it('rejects incompatible required mods', () => {
        const ready = readyPool();
        const [first] = ready.maps;
        if (!first) throw new Error('fixture has maps');
        first.requiredMods = [{ acronym: 'HR' }, { acronym: 'EZ' }];
        expect(() => validateMods(ready)).toThrow(/несовместимы/);
    });

    // legacy/test/editor.test.js:27.
    it('rejects an unknown setting name', () => {
        const ready = readyPool();
        const [first] = ready.maps;
        if (!first) throw new Error('fixture has maps');
        first.requiredMods = [
            { acronym: 'HD', settings: { no_such_setting: true } }
        ];
        expect(() => validateMods(ready)).toThrow(/неизвестная/);
    });

    // legacy/test/editor.test.js:28-29.
    it('accepts a mania_7k mod and rejects a mod blocked as key-changing', () => {
        const mania = offlinePool('mania_7k');
        const [first] = mania.maps;
        if (!first) throw new Error('fixture has maps');
        first.requiredMods = [{ acronym: 'CO', settings: { coverage: 0.5 } }];
        expect(() => validatePool(mania)).not.toThrow();
        expect(() => validateMods(mania)).not.toThrow();
        first.requiredMods = [{ acronym: '4K' }];
        expect(() => validateMods(mania)).toThrow(/недоступен/);
    });

    // legacy/test/editor.test.js:30.
    it('drops a setting explicitly set to its default value', () => {
        const pool = offlinePool();
        const [first] = pool.maps;
        if (!first) throw new Error('fixture has maps');
        first.requiredMods = [
            { acronym: 'DT', settings: { speed_change: 1.5 } }
        ];
        validateMods(pool);
        expect(first.requiredMods[0]?.settings).toBeUndefined();
    });
});

describe('validateMods ramps and ranges', () => {
    // legacy/test/mod-settings.test.js:68-69.
    it('rejects a WU/WD ramp with the wrong direction', () => {
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'WU',
                settings: { initial_rate: 1.6, final_rate: 1.4 }
            })
        ).toThrow(/конечная скорость/);
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'WD',
                settings: { initial_rate: 0.7, final_rate: 1 }
            })
        ).toThrow(/конечная скорость/);
    });

    // legacy/test/mod-settings.test.js:70-71.
    it('applies the WU/WD ramp defaults before checking direction and range', () => {
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'WU',
                settings: { initial_rate: 2 }
            })
        ).toThrow(/диапазона/);
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'WD',
                settings: { final_rate: 2 }
            })
        ).toThrow(/диапазона/);
    });

    // legacy/test/mod-settings.test.js:72-76.
    it('uses the ruleset extended difficulty bounds', () => {
        expect(() =>
            validate({
                mode: 'mania_7k',
                acronym: 'DA',
                settings: { extended_limits: true, overall_difficulty: -15 }
            })
        ).not.toThrow();
        expect(() =>
            validate({
                mode: 'mania_4k',
                acronym: 'DA',
                settings: { extended_limits: true, overall_difficulty: 15 }
            })
        ).not.toThrow();
        expect(() =>
            validate({
                mode: 'mania_4k',
                acronym: 'DA',
                settings: { extended_limits: true, overall_difficulty: 15.1 }
            })
        ).toThrow(/диапазона/);
        expect(() =>
            validate({
                mode: 'catch',
                acronym: 'DA',
                settings: { extended_limits: true, approach_rate: -1 }
            })
        ).toThrow(/диапазона/);
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'DA',
                settings: { extended_limits: true, approach_rate: -10 }
            })
        ).not.toThrow();
    });

    // legacy/editor/model.js:109-110: `extended_limits` gates the range by
    // truthiness, not by being exactly `true` — a non-boolean value still
    // extends the range, then fails its own type check.
    it('extends the range by truthiness before rejecting a non-boolean extended_limits', () => {
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'DA',
                settings: { approach_rate: -8, extended_limits: 1 }
            })
        ).toThrow(/extended_limits: неверный тип/);
    });

    // legacy/test/mod-settings.test.js:77-78.
    it('validates RD seed as a 32-bit range', () => {
        expect(() =>
            validate({ mode: 'osu', acronym: 'RD', settings: { seed: -1 } })
        ).not.toThrow();
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'RD',
                settings: { seed: 2_147_483_648 }
            })
        ).toThrow(/диапазона/);
    });

    // legacy/test/mod-settings.test.js:79-81.
    it('rejects a value off the setting step, except for DA', () => {
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'DT',
                settings: { speed_change: 1.234 }
            })
        ).toThrow(/шаг/);
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'RP',
                settings: { repulsion_strength: 0.21 }
            })
        ).toThrow(/шаг/);
        // DifficultyBindable clamps but does not quantize its value.
        expect(() =>
            validate({
                mode: 'osu',
                acronym: 'DA',
                settings: { overall_difficulty: 8.45 }
            })
        ).not.toThrow();
    });
});

describe('isPoolAvailable', () => {
    // legacy/test/editor.test.js:79-84, 89, 92.
    it('rejects a disabled, empty, unreviewed, offline or out-of-range pool; accepts once acknowledged', () => {
        const disabled: Pool = {
            ...pilotPool(),
            id: 'disabled',
            enabled: false
        };
        const broken: Pool = { ...pilotPool(), id: 'broken', maps: [] };
        const imported: Pool = {
            ...pilotPool(),
            id: 'imported',
            importInfo: { reviewed: true, issues: ['Уточнить FM'] }
        };
        const unreviewed: Pool = {
            ...pilotPool(),
            id: 'unreviewed',
            importInfo: { reviewed: false, issues: [] }
        };
        const offline: Pool = {
            ...pilotPool(),
            id: 'offline',
            availabilityError: 'Карта недоступна'
        };
        const badSettings = pilotPool();
        badSettings.id = 'badsettings';
        const [firstMap] = badSettings.maps;
        if (!firstMap) throw new Error('fixture has maps');
        firstMap.requiredMods = [
            { acronym: 'DT', settings: { speed_change: 8 } }
        ];

        const blocked = [
            disabled,
            broken,
            imported,
            unreviewed,
            offline,
            badSettings
        ];
        expect(blocked.every((pool) => !isPoolAvailable(pool))).toBe(true);

        imported.importInfo = {
            reviewed: true,
            issues: ['Уточнить FM'],
            resolvedIssues: ['Уточнить FM']
        };
        expect(isPoolAvailable(imported)).toBe(true);

        expect(
            poolProblems(badSettings).some((problem) =>
                problem.includes('диапазона')
            )
        ).toBe(true);
    });
});

describe('poolProblems', () => {
    it('does not mutate the pool it checks', () => {
        const pool = pilotPool();
        const [first] = pool.maps;
        if (!first) throw new Error('fixture has maps');
        pool.maps[0] = {
            ...first,
            requiredMods: [{ acronym: 'DT', settings: { speed_change: 1.5 } }]
        };
        const before = structuredClone(pool);
        expect(poolProblems(pool)).toEqual([]);
        expect(pool).toEqual(before);
    });

    it('rethrows errors that are not rule violations', () => {
        const pool = pilotPool();
        Object.defineProperty(pool, 'maps', {
            get: () => {
                throw new TypeError('boom');
            }
        });
        expect(() => poolProblems(pool)).toThrow(TypeError);
    });
});
