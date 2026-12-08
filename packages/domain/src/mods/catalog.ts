import { z } from 'zod';

import { type Mode, RULESET_BY_MODE } from '../mode';
import catalogJson from './catalog.json' with { type: 'json' };

const settingValueSchema = z.union([z.string(), z.number(), z.boolean()]);

const modSettingDefinitionSchema = z.strictObject({
    acronym: z.string(),
    rulesetId: z.number(),
    name: z.string(),
    type: z.enum(['number', 'boolean', 'string']),
    label: z.string(),
    description: z.string(),
    nullable: z.boolean(),
    defaultValue: settingValueSchema.optional(),
    minValue: z.number().optional(),
    maxValue: z.number().optional(),
    extendedMinValue: z.number().optional(),
    extendedMaxValue: z.number().optional(),
    step: z.number().optional(),
    wireType: z.enum(['int32', 'float32', 'double']).optional(),
    wirePrecision: z.number().optional(),
    control: z.enum(['slider', 'checkbox', 'select', 'number']),
    defaultLabel: z.string().optional(),
    options: z
        .array(
            z.strictObject({
                value: z.string(),
                label: z.string(),
                wireValue: z.number()
            })
        )
        .optional()
});

const modDefinitionSchema = z.strictObject({
    acronym: z.string(),
    name: z.string(),
    description: z.string(),
    freemod: z.boolean(),
    incompatible: z.array(z.string()),
    settings: z.array(modSettingDefinitionSchema)
});

export type ModSettingDefinition = z.infer<typeof modSettingDefinitionSchema>;
export type ModDefinition = z.infer<typeof modDefinitionSchema>;

// Generated from APL Ref (NOTICE.md). Strict: a regenerated file with new
// fields fails the tests instead of losing them silently.
export const MOD_CATALOG = z
    .array(
        z.strictObject({
            ruleset: z.number(),
            mods: z.array(modDefinitionSchema)
        })
    )
    .parse(catalogJson);

export const catalogMods = (mode: Mode): readonly ModDefinition[] =>
    MOD_CATALOG.find((entry) => entry.ruleset === RULESET_BY_MODE[mode])
        ?.mods ?? [];

export const findModDefinition = (
    mode: Mode,
    acronym: string
): ModDefinition | undefined =>
    catalogMods(mode).find((mod) => mod.acronym === acronym);
