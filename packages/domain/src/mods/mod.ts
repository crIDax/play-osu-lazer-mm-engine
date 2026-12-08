import { z } from 'zod';

const modSettingValueSchema = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null()
]);

export type ModSettingValue = z.infer<typeof modSettingValueSchema>;

export const modSchema = z.object({
    acronym: z.string(),
    settings: z.record(z.string(), modSettingValueSchema).optional()
});

export type Mod = z.infer<typeof modSchema>;

// MM policy: no automation, stable ScoreV2, key-changing mods or Dual Stages.
export const BLOCKED_MODS: ReadonlySet<string> = new Set([
    'RX',
    'AP',
    'AT',
    'CN',
    'SV2',
    'DS',
    '1K',
    '2K',
    '3K',
    '4K',
    '5K',
    '6K',
    '7K',
    '8K',
    '9K',
    '10K'
]);

// The public attributes endpoint ignores custom settings (checked with DT 1.2x).
const ATTRIBUTE_MODS: ReadonlySet<string> = new Set([
    'EZ',
    'HR',
    'HD',
    'DT',
    'NC',
    'HT',
    'FL',
    'SO',
    'SD',
    'PF'
]);

const hasSettings = (mod: Mod): boolean =>
    Object.keys(mod.settings ?? {}).length > 0;

export const supportsAttributes = (mods: readonly Mod[]): boolean =>
    mods.every((mod) => ATTRIBUTE_MODS.has(mod.acronym) && !hasSettings(mod));

// Stable form for hashing and comparison: mods and setting names sorted,
// empty settings dropped.
export const canonicalMods = (mods: readonly Mod[]): Mod[] =>
    mods
        .toSorted((a, b) => a.acronym.localeCompare(b.acronym))
        .map((mod) =>
            hasSettings(mod)
                ? {
                      acronym: mod.acronym,
                      settings: Object.fromEntries(
                          Object.entries(mod.settings ?? {}).toSorted(
                              ([a], [b]) => a.localeCompare(b)
                          )
                      )
                  }
                : { acronym: mod.acronym }
        );
