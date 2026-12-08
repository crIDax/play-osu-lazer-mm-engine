import type { Mod } from '../mods';
import type { Pool } from './pool-schema';
import { withoutTrailingDigits } from './trailing-digits';

// legacy/editor/model.js lazerTournament: pools of lazer tournaments keep
// the archive's own mod rules.
const LAZER_TOURNAMENT =
    /\b(?:COE|LCS|LGA|ANZT)\b|Roundtable EXPO|Lazer Tournament/i;

const MIRRORED_SECTIONS = new Set(['NM', 'HD', 'DT', 'TB']);

const mirrorMod = (): Mod => ({
    acronym: 'MR'
});

export interface MirrorStats {
    eligiblePools: number;
    excludedLazerPools: number;
    changedPools: number;
    changedMaps: number;
    // Mirror already allowed on a map of its own.
    alreadyMaps: number;
    conflictMaps: string[];
}

// Optional Mirror on one map of a pool; true when the map changed. A map that
// inherits its section's mods takes a copy of them and stops inheriting.
const mirrorMap = (
    { pool, stats }: { pool: Pool; stats: MirrorStats },
    map: Pool['maps'][number]
): boolean => {
    const section = pool.sections?.find(
        (candidate) => candidate.id === map.sectionId
    );
    const name =
        section?.name ?? map.section ?? withoutTrailingDigits(map.code);
    if (!MIRRORED_SECTIONS.has(name)) {
        return false;
    }
    const owner = map.inheritMods ? section : map;
    if (owner === undefined) {
        stats.conflictMaps.push(`${pool.id}/${map.code}: секция не найдена`);

        return false;
    }
    if (
        owner.requiredMods.some(({ acronym }) => ['HR', 'MR'].includes(acronym))
    ) {
        stats.conflictMaps.push(
            `${pool.id}/${map.code}: обязательный HR или MR`
        );

        return false;
    }
    const current = owner.allowedMods.find(({ acronym }) => acronym === 'MR');
    if (current && current.settings?.reflection !== 'Both') {
        stats.alreadyMaps++;

        return false;
    }
    if (map.inheritMods) {
        map.requiredMods = structuredClone(owner.requiredMods);
        map.allowedMods = structuredClone(owner.allowedMods);
        map.inheritMods = false;
    }
    const mirror = map.allowedMods.find(({ acronym }) => acronym === 'MR');
    if (mirror === undefined) {
        map.allowedMods.push(mirrorMod());
    } else if (mirror.settings) {
        const next = structuredClone(mirror);
        delete next.settings?.reflection;
        if (next.settings && Object.keys(next.settings).length === 0)
            delete next.settings;
        map.allowedMods[map.allowedMods.indexOf(mirror)] = next;
    }
    stats.changedMaps++;

    return true;
};

export const isLazerTournament = ({
    name,
    importInfo
}: Pick<Pool, 'name' | 'importInfo'>): boolean =>
    LAZER_TOURNAMENT.test(`${name} ${importInfo?.tournament ?? ''}`);

// legacy/editor/model.js mirrorArchivePools: allows optional Mirror on the NM,
// HD, DT and TB maps of every osu! pool that is not a lazer tournament's.
// Works on a copy.
export function mirrorArchivePools(source: readonly Pool[]): {
    pools: Pool[];
    stats: MirrorStats;
} {
    const pools = structuredClone([...source]);
    const stats: MirrorStats = {
        eligiblePools: 0,
        excludedLazerPools: 0,
        changedPools: 0,
        changedMaps: 0,
        alreadyMaps: 0,
        conflictMaps: []
    };
    for (const pool of pools) {
        if (pool.mode !== 'osu') {
            continue;
        }
        if (isLazerTournament(pool)) {
            stats.excludedLazerPools++;
            continue;
        }
        stats.eligiblePools++;
        // Every map is visited: no short-circuit.
        const changes = pool.maps.map((map) => mirrorMap({ pool, stats }, map));
        if (changes.includes(true)) {
            stats.changedPools++;
        }
    }

    return { pools, stats };
}
