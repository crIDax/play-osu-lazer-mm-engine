import type { Mode } from '../mode';
import { findModDefinition } from './catalog';
import type { ModSettingDefinition } from './catalog';

export interface ReceivedMod {
    acronym: string;
    settings?: Record<string, unknown>;
}

export interface SettingsComparison {
    mode: Mode;
    actual: ReceivedMod;
    expected: ReceivedMod;
    explicitOnly?: boolean;
    generatedSeed?: boolean;
}

const INVALID = Symbol('invalid setting');

type NormalizedSetting = string | number | boolean | null | typeof INVALID;

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

// On these characters Number() accepts exactly a signed decimal with an
// optional exponent (no hex, whitespace or Infinity) — the MVP's grammar.
const NUMERIC_TEXT = /^[\d.e+-]+$/i;

const normalizeOption = (
    value: unknown,
    definition: ModSettingDefinition
): NormalizedSetting => {
    const option = definition.options?.find(
        (candidate) =>
            candidate.value === value ||
            (Number.isInteger(candidate.wireValue) &&
                (candidate.wireValue === value ||
                    String(candidate.wireValue) === value))
    );
    return option?.value ?? INVALID;
};

const normalizeNumber = (
    value: unknown,
    definition: ModSettingDefinition
): NormalizedSetting => {
    const coerced =
        typeof value === 'string' && NUMERIC_TEXT.test(value)
            ? Number(value)
            : value;
    if (typeof coerced !== 'number' || !Number.isFinite(coerced)) {
        return INVALID;
    }
    let normalized: number = coerced;
    if (
        definition.wireType === 'int32' &&
        (!Number.isInteger(normalized) ||
            normalized < INT32_MIN ||
            normalized > INT32_MAX)
    ) {
        return INVALID;
    }
    if (definition.wirePrecision) {
        normalized =
            Math.round(normalized / definition.wirePrecision) *
            definition.wirePrecision;
    }
    if (definition.wireType === 'float32') normalized = Math.fround(normalized);
    return Number.isFinite(normalized) ? normalized : INVALID;
};

const normalizeBoolean = (value: unknown): NormalizedSetting => {
    const normalized =
        typeof value === 'string' && /^(?:true|false)$/i.test(value)
            ? value.toLowerCase() === 'true'
            : value;
    return typeof normalized === 'boolean' ? normalized : INVALID;
};

const normalizeSetting = ({
    value,
    definition
}: {
    value: unknown;
    definition: ModSettingDefinition | undefined;
}): NormalizedSetting => {
    if (!definition) return INVALID;
    let resolved = value;
    if (resolved === undefined) {
        resolved =
            definition.defaultValue ?? (definition.nullable ? null : undefined);
    }
    if (resolved === null) return definition.nullable ? null : INVALID;
    if (definition.options) return normalizeOption(resolved, definition);
    if (definition.type === 'number')
        return normalizeNumber(resolved, definition);
    if (definition.type === 'boolean') return normalizeBoolean(resolved);
    return typeof resolved === 'string' ? resolved : INVALID;
};

// Required/playlist mods must also preserve defaults. Optional mods may
// customize unspecified settings.
export const settingsMismatch = ({
    mode,
    actual,
    expected,
    explicitOnly = false,
    generatedSeed = false
}: SettingsComparison): string | null => {
    const definition = findModDefinition(mode, expected.acronym);
    if (!definition) return 'unknown_mod';
    const wanted = expected.settings ?? {};
    const received = actual.settings ?? {};
    const keys = new Set([
        ...Object.keys(wanted),
        ...(explicitOnly ? [] : Object.keys(received))
    ]);
    for (const key of keys) {
        const setting = definition.settings.find((s) => s.name === key);
        // RD/TP record their generated random seed in the score, even when
        // no seed was fixed in the pool.
        if (
            generatedSeed &&
            key === 'seed' &&
            setting?.nullable &&
            wanted.seed == null
        ) {
            if (
                normalizeSetting({
                    value: received.seed,
                    definition: setting
                }) === INVALID
            ) {
                return key;
            }
            continue;
        }
        const receivedValue = normalizeSetting({
            value: received[key],
            definition: setting
        });
        const wantedValue = normalizeSetting({
            value: wanted[key],
            definition: setting
        });
        if (
            receivedValue === INVALID ||
            wantedValue === INVALID ||
            receivedValue !== wantedValue
        ) {
            return key;
        }
    }
    return null;
};
