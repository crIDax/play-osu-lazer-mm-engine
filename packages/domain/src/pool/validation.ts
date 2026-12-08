import { DomainError, ensure } from '../errors';
import { type Mode, RULESET_BY_MODE, maniaKeys } from '../mode';
import {
    BLOCKED_MODS,
    type Mod,
    type ModDefinition,
    type ModSettingDefinition,
    type ModSettingValue,
    catalogMods
} from '../mods';
import { MAX_POOL_MAPS, type Pool, type PoolMap } from './pool-schema';

// legacy/editor/model.js:18-22.
export function importProblems(pool: Pick<Pool, 'importInfo'>): string[] {
    const info = pool.importInfo;
    if (!info) return [];
    const resolved = info.resolvedIssues ?? [];
    const reviewNotice =
        info.reviewed === true
            ? []
            : ['Проверьте правила и подтвердите адаптацию для ММ BO7.'];
    const openIssues = (info.issues ?? []).filter(
        (issue) => !resolved.includes(issue)
    );
    return [...reviewNotice, ...openIssues];
}

type ModdedPool = {
    mode: Mode;
    maps: { code: string; requiredMods: Mod[]; allowedMods: Mod[] }[];
};

const RAMP_STEP_TOLERANCE = 1e-6;
const WU_DEFAULT_FINAL_RATE = 1.5;
const WD_DEFAULT_FINAL_RATE = 0.75;

function settingRange({
    setting,
    extended
}: {
    setting: ModSettingDefinition;
    extended: boolean;
}): { min: number | undefined; max: number | undefined } {
    return {
        min: extended
            ? (setting.extendedMinValue ?? setting.minValue)
            : setting.minValue,
        max: extended
            ? (setting.extendedMaxValue ?? setting.maxValue)
            : setting.maxValue
    };
}

// legacy/editor/model.js:108-114 (the numeric branch of the settings loop).
function checkNumericSetting({
    prefix,
    value,
    setting,
    modAcronym,
    extended
}: {
    prefix: string;
    value: unknown;
    setting: ModSettingDefinition;
    modAcronym: string;
    extended: boolean;
}): void {
    const { min, max } = settingRange({ setting, extended });
    ensure(
        typeof value === 'number' &&
            Number.isFinite(value) &&
            (min === undefined || value >= min) &&
            (max === undefined || value <= max),
        `${prefix}: вне допустимого диапазона.`
    );
    if (setting.step === 1) {
        ensure(Number.isInteger(value), `${prefix}: нужно целое число.`);
    } else if (setting.step && modAcronym !== 'DA') {
        const steps = value / setting.step;
        ensure(
            Math.abs(steps - Math.round(steps)) < RAMP_STEP_TOLERANCE,
            `${prefix}: нужен шаг ${setting.step}, иначе lazer округлит значение.`
        );
    }
}

// legacy/editor/model.js:102-114 (one entry of `Object.entries(mod.settings)`).
function checkModSettingValue({
    code,
    mod,
    definition,
    name,
    value
}: {
    code: string;
    mod: Mod;
    definition: ModDefinition;
    name: string;
    value: ModSettingValue;
}): void {
    const setting = definition.settings.find((s) => s.name === name);
    const prefix = `${code}: ${mod.acronym}.${name}`;
    ensure(setting, `${prefix}: неизвестная настройка.`);
    ensure(typeof value === setting.type, `${prefix}: неверный тип.`);
    if (setting.options) {
        ensure(
            setting.options.some((option) => option.value === value),
            `${prefix}: неизвестное значение.`
        );
    }
    if (setting.type === 'number') {
        checkNumericSetting({
            prefix,
            value,
            setting,
            modAcronym: mod.acronym,
            extended: Boolean(mod.settings?.extended_limits)
        });
    }
}

function rampRate(
    value: ModSettingValue | undefined,
    fallback: number
): number {
    return typeof value === 'number' ? value : fallback;
}

// legacy/editor/model.js:116-119.
function checkRampOrder({ code, mod }: { code: string; mod: Mod }): void {
    if (mod.acronym !== 'WU' && mod.acronym !== 'WD') return;
    const initial = rampRate(mod.settings?.initial_rate, 1);
    const defaultFinal =
        mod.acronym === 'WU' ? WU_DEFAULT_FINAL_RATE : WD_DEFAULT_FINAL_RATE;
    const final = rampRate(mod.settings?.final_rate, defaultFinal);
    const direction = mod.acronym === 'WU' ? 'выше' : 'ниже';
    ensure(
        mod.acronym === 'WU' ? final > initial : final < initial,
        `${code}: ${mod.acronym} — конечная скорость должна быть ${direction} начальной.`
    );
}

// legacy/editor/model.js:120-122: match the referee editor's serialization —
// omit explicitly entered defaults, then drop an empty settings object.
function dropDefaultSettings({
    mod,
    definition
}: {
    mod: Mod;
    definition: ModDefinition;
}): void {
    const settings = mod.settings;
    if (!settings) return;
    for (const setting of definition.settings) {
        if (
            setting.defaultValue !== undefined &&
            settings[setting.name] === setting.defaultValue
        ) {
            delete settings[setting.name];
        }
    }
    if (Object.keys(settings).length === 0) {
        delete mod.settings;
    }
}

// legacy/editor/model.js:94-124 (one of `[[required,false],[allowed,true]]`).
function validateModList({
    code,
    list,
    freemod,
    catalog
}: {
    code: string;
    list: Mod[];
    freemod: boolean;
    catalog: readonly ModDefinition[];
}): void {
    ensure(
        new Set(list.map((mod) => mod.acronym)).size === list.length,
        `${code}: повторяется мод.`
    );
    for (const mod of list) {
        const definition = catalog.find((m) => m.acronym === mod.acronym);
        ensure(
            definition && !BLOCKED_MODS.has(mod.acronym),
            `${code}: ${mod.acronym} недоступен в этой дисциплине ММ.`
        );
        ensure(
            freemod ? definition.freemod : mod.acronym !== 'NF',
            `${code}: ${mod.acronym} недопустим как ${freemod ? 'разрешённый' : 'обязательный'} мод.`
        );
        for (const [name, value] of Object.entries(mod.settings ?? {})) {
            checkModSettingValue({ code, mod, definition, name, value });
        }
        checkRampOrder({ code, mod });
        dropDefaultSettings({ mod, definition });
    }
}

function incompatibleWith({
    catalog,
    acronym
}: {
    catalog: readonly ModDefinition[];
    acronym: string;
}): readonly string[] {
    return catalog.find((mod) => mod.acronym === acronym)?.incompatible ?? [];
}

// legacy/editor/model.js:125-129.
function checkModCompatibility({
    code,
    required,
    allowed,
    catalog
}: {
    code: string;
    required: Mod[];
    allowed: Mod[];
    catalog: readonly ModDefinition[];
}): void {
    for (const a of required) {
        for (const b of [...required, ...allowed]) {
            if (a === b) continue;
            ensure(
                a.acronym !== b.acronym,
                `${code}: мод одновременно обязательный и разрешённый.`
            );
            ensure(
                !incompatibleWith({ catalog, acronym: a.acronym }).includes(
                    b.acronym
                ) &&
                    !incompatibleWith({
                        catalog,
                        acronym: b.acronym
                    }).includes(a.acronym),
                `${code}: несовместимы ${a.acronym} и ${b.acronym}.`
            );
        }
    }
}

// legacy/editor/model.js:90-132. Mutates the input: this is normalization,
// settings equal to their default value are dropped in place.
export function validateMods<P extends ModdedPool>(pool: P): P {
    const catalog = catalogMods(pool.mode);
    for (const map of pool.maps) {
        const { requiredMods: required, allowedMods: allowed } = map;
        validateModList({
            code: map.code,
            list: required,
            freemod: false,
            catalog
        });
        validateModList({
            code: map.code,
            list: allowed,
            freemod: true,
            catalog
        });
        checkModCompatibility({ code: map.code, required, allowed, catalog });
    }
    return pool;
}

// legacy/core.js:77-106. Limits named per Task 6 brief.
const MIN_MAP_COUNT = 9; // 8 maps + TB
const MAX_POOL_NAME_LENGTH = 100;
const DEFAULT_MAX_RATING = 10_000;
const POOL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/;
const MAP_CODE_PATTERN = /^[A-Z0-9_-]{1,12}$/;
const MOD_ACRONYM_PATTERN = /^[A-Z0-9]{1,4}$/;
const KEY_CHANGING_MOD_PATTERN = /^\d+K$/;
// Automation and stable ScoreV2: a separate list from BLOCKED_MODS, its own message.
const AUTOMATION_MODS: ReadonlySet<string> = new Set([
    'RX',
    'AP',
    'AT',
    'CN',
    'SV2'
]);

function checkNativeRuleset({ pool, map }: { pool: Pool; map: PoolMap }): void {
    ensure(
        Number.isInteger(map.nativeRuleset),
        'Нет проверенного исходного ruleset карты.'
    );
    const native = map.nativeRuleset === RULESET_BY_MODE[pool.mode];
    ensure(
        native ||
            (pool.mode === 'catch' &&
                map.nativeRuleset === 0 &&
                typeof map.originalPool === 'string' &&
                map.originalPool.trim()),
        'Конверт разрешён только в catch со ссылкой на исходный пул.'
    );
}

function checkMapMod({
    list,
    mod
}: {
    list: 'requiredMods' | 'allowedMods';
    mod: Mod;
}): void {
    ensure(MOD_ACRONYM_PATTERN.test(mod.acronym), 'Неверный мод.');
    ensure(
        !AUTOMATION_MODS.has(mod.acronym),
        'Автоматизация и stable ScoreV2 недопустимы.'
    );
    ensure(
        !KEY_CHANGING_MOD_PATTERN.test(mod.acronym) && mod.acronym !== 'DS',
        'Key-changing моды не разрешены.'
    );
    ensure(
        list !== 'requiredMods' || mod.acronym !== 'NF',
        'Обязательный NF не разрешён.'
    );
}

function checkPoolMap({ pool, map }: { pool: Pool; map: PoolMap }): void {
    ensure(MAP_CODE_PATTERN.test(map.code), 'Неверный код карты.');
    ensure(
        Number.isSafeInteger(map.beatmapId) && map.beatmapId > 0,
        'Неверный beatmap ID.'
    );
    checkNativeRuleset({ pool, map });
    const keys = maniaKeys(pool.mode);
    if (keys !== undefined) {
        ensure(map.keys === keys, 'Число клавиш не соответствует дисциплине.');
    }
    for (const list of ['requiredMods', 'allowedMods'] as const) {
        for (const mod of map[list]) {
            checkMapMod({ list, mod });
        }
    }
}

function checkRatingRange(pool: Pool): void {
    const min = pool.minRating ?? 0;
    const max = pool.maxRating ?? DEFAULT_MAX_RATING;
    ensure(
        Number.isFinite(min) && Number.isFinite(max) && min <= max,
        'Неверный диапазон пула.'
    );
}

export function validatePool(pool: Pool): Pool {
    ensure(POOL_ID_PATTERN.test(pool.id), 'Неверный id пула.');
    ensure(pool.name.length <= MAX_POOL_NAME_LENGTH, 'Неверное имя пула.');
    ensure(
        pool.maps.length >= MIN_MAP_COUNT,
        'Пул: минимум 8 карт и отдельный TB.'
    );
    ensure(
        pool.maps.length <= MAX_POOL_MAPS,
        `Пул: максимум ${MAX_POOL_MAPS} карт.`
    );
    ensure(
        pool.maps.filter((map) => map.tb === true).length === 1,
        'Пулу нужен ровно один TB.'
    );
    ensure(
        new Set(pool.maps.map((map) => map.code)).size === pool.maps.length,
        'Повторяющиеся коды карт.'
    );
    ensure(
        new Set(pool.maps.map((map) => map.beatmapId)).size ===
            pool.maps.length,
        'Повторяющиеся карты.'
    );
    for (const map of pool.maps) {
        checkPoolMap({ pool, map });
    }
    checkRatingRange(pool);
    return pool;
}

// legacy/core.js:108-113.
export function poolProblems(pool: Pool): string[] {
    const problems = importProblems(pool);
    if (pool.availabilityError) problems.push(pool.availabilityError);
    try {
        validatePool(pool);
        validateMods(structuredClone(pool));
    } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        problems.push(error.message);
    }
    return [...new Set(problems)];
}

// legacy/core.js:114.
export function isPoolAvailable(pool: Pool): boolean {
    return pool.enabled !== false && poolProblems(pool).length === 0;
}
