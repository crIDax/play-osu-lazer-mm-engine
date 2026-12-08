import { type Mode, maniaKeys } from '../mode';
import type { Mod } from '../mods';
import {
    type MapStats,
    type PoolMap,
    type PoolSection,
    attributesSignature
} from '../pool';

// legacy/editor/view.js:3-71 (there: number, duration, effective, modSummary,
// columns, moddedStats, statValue). esc, image, statsGrid and renderTable are
// HTML rendering and stay out of the domain package.

// HR raises HP, and (outside mania) AR/OD, by 40%; also the mania OD inverse
// factor EZ undoes (legacy reuses the same 1.4 in both formulas).
const HARD_ROCK_MULTIPLIER = 1.4;
// HR raises CS by 30% (osu/catch only).
const HARD_ROCK_CS_MULTIPLIER = 1.3;
// EZ halves HP, and (outside mania) CS/AR/OD.
const EASY_MULTIPLIER = 0.5;
// HP/CS/AR/OD ceiling after HR.
const STAT_CAP = 10;
// Mania OD hit window in ms: window = MANIA_OD_WINDOW_MS - MANIA_OD_SLOPE * OD.
const MANIA_OD_WINDOW_MS = 64;
const MANIA_OD_SLOPE = 3;
// osu!/catch approach-rate preempt time (ms) at AR 5, the pivot where the
// preempt-per-AR slope changes.
const AR5_PREEMPT_MS = 1200;
const AR_PIVOT = 5;
// ms of preempt per AR step below/above the pivot.
const AR_PREEMPT_SLOPE_BELOW_PIVOT = 120;
const AR_PREEMPT_SLOPE_ABOVE_PIVOT = 150;
// osu! OD 300 hit window (ms): window = OSU_OD_WINDOW_MS - OSU_OD_SLOPE * OD.
const OSU_OD_WINDOW_MS = 80;
const OSU_OD_SLOPE = 6;
// taiko OD hit window (ms): window = TAIKO_OD_WINDOW_MS - TAIKO_OD_SLOPE * OD.
const TAIKO_OD_WINDOW_MS = 50;
const TAIKO_OD_SLOPE = 3;
// Default rate when DT/NC or HT/DC carry no custom speed_change setting.
const DT_NC_RATE = 1.5;
const HT_DC_RATE = 0.75;

export const STAT_KEYS = [
    'star',
    'bpm',
    'length',
    'cs',
    'ar',
    'od',
    'hp',
    'keys',
    'objects',
    'fullLength',
    'maxCombo'
] as const;

export type StatKey = (typeof STAT_KEYS)[number];

export interface ModSource {
    requiredMods?: Mod[];
    allowedMods?: Mod[];
}

// Shape shared by statValue, effectiveMods and moddedStats: enough of a pool
// to find the map's section and apply mode-specific stat formulas.
type StatsPool = { mode: Mode; sections?: PoolSection[] };

// Number.isFinite as a type guard: rejects non-numbers without coercion.
const isFiniteNumber = (value: unknown): value is number =>
    Number.isFinite(value);

export const formatNumber = (
    value: number | null | undefined,
    digits = 1
): string =>
    isFiniteNumber(value) ? Number(value.toFixed(digits)).toString() : '—';

export const formatDuration = (seconds: number | null | undefined): string => {
    if (!isFiniteNumber(seconds)) return '—';
    const total = Math.round(seconds);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

export const effectiveMods = (
    pool: StatsPool,
    map: Partial<PoolMap>
): ModSource | undefined =>
    map.inheritMods
        ? pool.sections?.find((section) => section.id === map.sectionId)
        : map;

export function modSummary(target: ModSource | undefined): string {
    const required =
        (target?.requiredMods ?? [])
            .map(
                (mod) =>
                    mod.acronym +
                    (Object.keys(mod.settings ?? {}).length > 0 ? '*' : '')
            )
            .join('+') || 'NM';
    return (
        required +
        (target?.allowedMods?.length
            ? ` / FM: ${target.allowedMods.map((mod) => mod.acronym).join('+')}`
            : '')
    );
}

const isManiaMode = (mode: Mode): boolean => maniaKeys(mode) !== undefined;

export function statColumns(mode: Mode): StatKey[] {
    const common: StatKey[] = ['star', 'bpm', 'length'];
    if (mode === 'osu') return [...common, 'cs', 'ar', 'od', 'hp'];
    if (mode === 'catch') return [...common, 'cs', 'ar', 'hp'];
    return [
        ...common,
        ...(isManiaMode(mode) ? (['keys'] as const) : []),
        'od',
        'hp',
        'objects'
    ];
}

function applyHardRock(stats: MapStats, mode: Mode): void {
    if (isFiniteNumber(stats.hp)) {
        stats.hp = Math.min(stats.hp * HARD_ROCK_MULTIPLIER, STAT_CAP);
    }
    if (mode === 'osu' || mode === 'catch') {
        if (isFiniteNumber(stats.cs)) {
            stats.cs = Math.min(stats.cs * HARD_ROCK_CS_MULTIPLIER, STAT_CAP);
        }
        if (isFiniteNumber(stats.ar)) {
            stats.ar = Math.min(stats.ar * HARD_ROCK_MULTIPLIER, STAT_CAP);
        }
    }
    const mania = isManiaMode(mode);
    if (!mania && isFiniteNumber(stats.od)) {
        stats.od = Math.min(stats.od * HARD_ROCK_MULTIPLIER, STAT_CAP);
    }
    if (mania && isFiniteNumber(stats.od)) {
        stats.od =
            (MANIA_OD_WINDOW_MS -
                (MANIA_OD_WINDOW_MS - MANIA_OD_SLOPE * stats.od) /
                    HARD_ROCK_MULTIPLIER) /
            MANIA_OD_SLOPE;
    }
}

function applyEasy(stats: MapStats, mode: Mode): void {
    if (isFiniteNumber(stats.hp)) {
        stats.hp = stats.hp * EASY_MULTIPLIER;
    }
    if (mode === 'osu' || mode === 'catch') {
        if (isFiniteNumber(stats.cs)) {
            stats.cs = stats.cs * EASY_MULTIPLIER;
        }
        if (isFiniteNumber(stats.ar)) {
            stats.ar = stats.ar * EASY_MULTIPLIER;
        }
    }
    const mania = isManiaMode(mode);
    if (!mania && isFiniteNumber(stats.od)) {
        stats.od = stats.od * EASY_MULTIPLIER;
    }
    if (mania && isFiniteNumber(stats.od)) {
        // Same 1.4 as HR (see HARD_ROCK_MULTIPLIER): EZ loosens the mania OD
        // hit window by the factor HR tightens it by.
        stats.od =
            (MANIA_OD_WINDOW_MS -
                (MANIA_OD_WINDOW_MS - MANIA_OD_SLOPE * stats.od) *
                    HARD_ROCK_MULTIPLIER) /
            MANIA_OD_SLOPE;
    }
}

// The four DA settings that override a stat outright, in legacy order.
const DA_SETTINGS: readonly [string, 'cs' | 'ar' | 'od' | 'hp'][] = [
    ['circle_size', 'cs'],
    ['approach_rate', 'ar'],
    ['overall_difficulty', 'od'],
    ['drain_rate', 'hp']
];

function applyDifficultyAdjust(stats: MapStats, mods: readonly Mod[]): void {
    const adjust = mods.find((mod) => mod.acronym === 'DA')?.settings ?? {};
    for (const [setting, key] of DA_SETTINGS) {
        const value = adjust[setting];
        // Ruling: Number.isFinite, no coercion — a string DA setting is ignored.
        if (isFiniteNumber(value)) {
            stats[key] = value;
        }
    }
}

const SPEED_MODS: ReadonlySet<string> = new Set(['DT', 'NC', 'HT', 'DC']);

function effectiveRate(mods: readonly Mod[]): number {
    const speed = mods.find((mod) => SPEED_MODS.has(mod.acronym));
    if (!speed) return 1;
    const change = speed.settings?.speed_change;
    if (typeof change === 'number') return change;
    return speed.acronym === 'DT' || speed.acronym === 'NC'
        ? DT_NC_RATE
        : HT_DC_RATE;
}

function applyRate(
    stats: MapStats,
    { mode, rate }: { mode: Mode; rate: number }
): void {
    if (rate === 1) return;
    if (isFiniteNumber(stats.bpm)) {
        stats.bpm = stats.bpm * rate;
    }
    if (isFiniteNumber(stats.hitLength)) {
        stats.hitLength = stats.hitLength / rate;
    }
    if (isFiniteNumber(stats.totalLength)) {
        stats.totalLength = stats.totalLength / rate;
    }
    if ((mode === 'osu' || mode === 'catch') && isFiniteNumber(stats.ar)) {
        const ar = stats.ar;
        const preempt =
            (ar <= AR_PIVOT
                ? AR5_PREEMPT_MS +
                  AR_PREEMPT_SLOPE_BELOW_PIVOT * (AR_PIVOT - ar)
                : AR5_PREEMPT_MS -
                  AR_PREEMPT_SLOPE_ABOVE_PIVOT * (ar - AR_PIVOT)) / rate;
        stats.ar =
            preempt >= AR5_PREEMPT_MS
                ? AR_PIVOT +
                  (AR5_PREEMPT_MS - preempt) / AR_PREEMPT_SLOPE_BELOW_PIVOT
                : AR_PIVOT +
                  (AR5_PREEMPT_MS - preempt) / AR_PREEMPT_SLOPE_ABOVE_PIVOT;
    }
    if ((mode === 'osu' || mode === 'taiko') && isFiniteNumber(stats.od)) {
        const [windowMs, slope]: [number, number] =
            mode === 'osu'
                ? [OSU_OD_WINDOW_MS, OSU_OD_SLOPE]
                : [TAIKO_OD_WINDOW_MS, TAIKO_OD_SLOPE];
        stats.od = (windowMs - (windowMs - slope * stats.od) / rate) / slope;
    }
}

function moddedStats(
    pool: StatsPool,
    map: Partial<PoolMap>
): { stats: MapStats; mods: Mod[]; rate: number } {
    const stats: MapStats = { ...map.stats };
    const mods = effectiveMods(pool, map)?.requiredMods ?? [];
    const has = (acronym: string) =>
        mods.some((mod) => mod.acronym === acronym);
    if (has('HR')) applyHardRock(stats, pool.mode);
    if (has('EZ')) applyEasy(stats, pool.mode);
    applyDifficultyAdjust(stats, mods);
    const rate = effectiveRate(mods);
    applyRate(stats, { mode: pool.mode, rate });
    return { stats, mods, rate };
}

// key === 'star': NM shows the stored nomod rating (catch converts have
// none); a modded pool shows the cached osu! API rating only while it
// still matches the current mod signature, else '—' until recalculated.
function starValue({
    pool,
    map,
    mods
}: {
    pool: StatsPool;
    map: Partial<PoolMap>;
    mods: readonly Mod[];
}): string {
    if (mods.length === 0) {
        return formatNumber(
            pool.mode === 'catch' && map.nativeRuleset === 0
                ? null
                : map.starRatingNM,
            2
        );
    }
    const exact =
        map.calculated?.signature ===
        attributesSignature({ mode: pool.mode, map, mods })
            ? map.calculated.attributes?.star_rating
            : null;
    return formatNumber(exact, 2);
}

export function statValue({
    pool,
    map,
    key
}: {
    pool: StatsPool;
    map: Partial<PoolMap>;
    key: StatKey;
}): string {
    const { stats, mods, rate } = moddedStats(pool, map);
    if (key === 'star') return starValue({ pool, map, mods });
    if (key === 'length') {
        return formatDuration(
            stats.hitLength ??
                (isFiniteNumber(map.lengthSeconds)
                    ? map.lengthSeconds / rate
                    : null)
        );
    }
    if (key === 'keys') return formatNumber(map.keys, 0);
    // statsGrid cells beyond the legacy table columns: the full length at the
    // effective rate, and max combo (legacy/editor/view.js:74).
    if (key === 'fullLength') {
        return formatDuration(
            isFiniteNumber(map.lengthSeconds) ? map.lengthSeconds / rate : null
        );
    }
    if (key === 'maxCombo') return formatNumber(map.stats?.maxCombo, 0);
    return formatNumber(stats[key], key === 'objects' ? 0 : 1);
}
