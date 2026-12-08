import type { Mod } from '../mods';
import type { PoolDraft } from './pool-schema';
import { withoutTrailingDigits } from './trailing-digits';

type ModOwner = { requiredMods?: Mod[]; allowedMods?: Mod[] };
type MapReference = { index: number; code: string | null };

export interface MirrorVariantEdit {
    location: 'section' | 'map';
    id: string;
    maps: MapReference[];
    reflectionBefore: 'Both';
    reflectionAfter: 'Any';
}

export interface MirrorVariantSkip {
    location: 'section' | 'map';
    id: string;
    maps: MapReference[];
    reason: 'required-mr';
}

const isHr = (name?: string) => name?.trim().toUpperCase() === 'HR';

// Only the explicit Both restriction is removed. Drafts may be incomplete,
// so keep every other field exactly as it was stored.
export const unlockMirrorVariants = <P extends PoolDraft>(source: P) => {
    const pool = structuredClone(source);
    const edits: MirrorVariantEdit[] = [];
    const skips: MirrorVariantSkip[] = [];
    const mapReference = (index: number): MapReference => ({
        index,
        code: pool.maps[index]?.code ?? null
    });
    const visit = (
        owner: ModOwner,
        {
            location,
            id,
            maps,
            hr
        }: Pick<MirrorVariantEdit, 'location' | 'id' | 'maps'> & {
            hr: boolean;
        }
    ) => {
        const required = owner.requiredMods?.find(
            (mod) => mod.acronym === 'MR' && mod.settings?.reflection === 'Both'
        );
        if (required && hr)
            skips.push({ location, id, maps, reason: 'required-mr' });
        let changed = false;
        for (const mods of [
            hr ? [] : (owner.requiredMods ?? []),
            owner.allowedMods ?? []
        ]) {
            for (const [index, mod] of mods.entries()) {
                if (mod.acronym !== 'MR' || mod.settings?.reflection !== 'Both')
                    continue;
                const next = structuredClone(mod);
                delete next.settings?.reflection;
                if (next.settings && Object.keys(next.settings).length === 0)
                    delete next.settings;
                mods[index] = next;
                changed = true;
            }
        }
        if (!changed) return;
        edits.push({
            location,
            id,
            maps,
            reflectionBefore: 'Both',
            reflectionAfter: 'Any'
        });
    };
    for (const section of pool.sections ?? []) {
        visit(section, {
            location: 'section',
            id: section.id,
            hr: isHr(section.name),
            maps: pool.maps.flatMap((map, index) =>
                map.inheritMods && map.sectionId === section.id
                    ? [mapReference(index)]
                    : []
            )
        });
    }
    for (const [index, map] of pool.maps.entries()) {
        const sectionName =
            pool.sections?.find((section) => section.id === map.sectionId)
                ?.name ??
            map.section ??
            withoutTrailingDigits(map.code ?? '');
        visit(map, {
            location: 'map',
            id: String(index),
            hr: isHr(sectionName),
            maps: [mapReference(index)]
        });
    }
    return { pool, edits, skips };
};
