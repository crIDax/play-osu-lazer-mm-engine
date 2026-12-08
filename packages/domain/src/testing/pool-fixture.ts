import { type Mode, RULESET_BY_MODE, maniaKeys } from '../mode';
import type { Pool } from '../pool';

// 8 maps + TB.
const MAP_COUNT = 9;
const FIRST_BEATMAP_ID = 100;

// legacy/test/mm.test.js:14-16. Offline: the beatmap IDs are not real maps.
export const offlinePool = (mode: Mode = 'osu'): Pool => ({
    id: `test_${mode}`,
    name: 'OFFLINE FIXTURE — NOT REAL BEATMAPS',
    mode,
    maps: Array.from({ length: MAP_COUNT }, (_, index) => {
        const tb = index === MAP_COUNT - 1;
        return {
            code: tb ? 'TB' : `NM${index + 1}`,
            tb,
            beatmapId: FIRST_BEATMAP_ID + index,
            nativeRuleset: RULESET_BY_MODE[mode],
            keys: maniaKeys(mode),
            requiredMods: [],
            allowedMods: []
        };
    })
});

// legacy/test/editor.test.js:12.
export const pilotPool = (): Pool => ({
    ...offlinePool('osu'),
    id: 'pilot',
    name: 'Пилот'
});
