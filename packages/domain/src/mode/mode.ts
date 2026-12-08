import { z } from 'zod';

export const MODES = ['osu', 'taiko', 'catch', 'mania_4k', 'mania_7k'] as const;

export const modeSchema = z.enum(MODES);

export type Mode = z.infer<typeof modeSchema>;

// osu!lazer ruleset ids; both mania ladders play ruleset 3.
export const RULESET_BY_MODE = {
    osu: 0,
    taiko: 1,
    catch: 2,
    mania_4k: 3,
    mania_7k: 3
} as const satisfies Record<Mode, number>;

export const MODE_NAMES: Readonly<Record<Mode, string>> = {
    osu: 'osu!',
    taiko: 'taiko',
    catch: 'catch',
    mania_4k: 'mania 4K',
    mania_7k: 'mania 7K'
};

const MANIA_KEYS: Readonly<Partial<Record<Mode, number>>> = {
    mania_4k: 4,
    mania_7k: 7
};

export const maniaKeys = (mode: Mode): number | undefined => MANIA_KEYS[mode];
