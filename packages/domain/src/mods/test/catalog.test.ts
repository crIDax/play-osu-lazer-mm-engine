import { describe, expect, it } from 'vitest';

import { MOD_CATALOG, catalogMods, findModDefinition } from '../catalog';

describe('mod catalog', () => {
    it('parses four rulesets with 149 settings in total', () => {
        expect(MOD_CATALOG.map((entry) => entry.ruleset)).toEqual([0, 1, 2, 3]);
        const settings = MOD_CATALOG.flatMap((entry) =>
            entry.mods.flatMap((mod) => mod.settings)
        );
        expect(settings).toHaveLength(149);
    });

    it('shares the mania catalog between both mania ladders', () => {
        expect(catalogMods('mania_4k')).toBe(catalogMods('mania_7k'));
    });

    it('isolates rulesets', () => {
        expect(findModDefinition('mania_4k', 'CO')?.acronym).toBe('CO');
        expect(findModDefinition('osu', 'CO')).toBeUndefined();
    });
});
