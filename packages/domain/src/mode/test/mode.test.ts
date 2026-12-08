import { describe, expect, it } from 'vitest';

import {
    MODES,
    MODE_NAMES,
    RULESET_BY_MODE,
    maniaKeys,
    modeSchema
} from '../mode';

describe('mode', () => {
    it('lists the five ladders in MVP order', () => {
        expect(MODES).toEqual([
            'osu',
            'taiko',
            'catch',
            'mania_4k',
            'mania_7k'
        ]);
    });

    it('maps both mania ladders to ruleset 3', () => {
        expect(RULESET_BY_MODE).toEqual({
            osu: 0,
            taiko: 1,
            catch: 2,
            mania_4k: 3,
            mania_7k: 3
        });
    });

    it.each(['mania', 'OSU', '', undefined])('rejects %s', (value) => {
        expect(modeSchema.safeParse(value).success).toBe(false);
    });

    it('knows key counts only for mania', () => {
        expect(maniaKeys('mania_4k')).toBe(4);
        expect(maniaKeys('mania_7k')).toBe(7);
        expect(maniaKeys('osu')).toBeUndefined();
    });

    it('has display names from the MVP editor', () => {
        expect(MODE_NAMES.mania_7k).toBe('mania 7K');
        expect(MODE_NAMES.osu).toBe('osu!');
    });
});
