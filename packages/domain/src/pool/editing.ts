import { ensure } from '../errors';
import {
    type EditablePool,
    MAX_POOL_MAPS,
    type Pool,
    type PoolDraft,
    type PoolMap,
    type PoolSection
} from './pool-schema';
import { sortedSections } from './sorting';
import { withoutTrailingDigits } from './trailing-digits';

// legacy/editor/model.js:50-89.

const MAX_SECTIONS = 50;
const MAX_SECTION_NAME_LENGTH = 80;

// legacy/editor/model.js:51-55 (there: beatmapId).
export function parseBeatmapId(value: unknown): number {
    const text = String(value).trim();
    const match =
        text.match(/^\d+$/) ??
        // The id ends at `?`, `#` or the end; the tail is never read, so
        // there is nothing to backtrack (security/detect-unsafe-regex).
        text.match(
            /^https:\/\/osu\.ppy\.sh\/(?:beatmaps|b)\/(\d+)(?:[?#]|$)/
        ) ??
        text.match(
            /^https:\/\/osu\.ppy\.sh\/beatmapsets\/\d+#(?:osu|taiko|fruits|mania)\/(\d+)$/
        );
    const id = Number(match?.[1] ?? match?.[0]);
    ensure(
        Number.isSafeInteger(id) && id > 0,
        'Нужен ID или ссылка на конкретную сложность osu!, не только на сет.'
    );
    return id;
}

type DraftMap = PoolDraft['maps'][number];

// Resolves (and, for a map without a matching section, creates) the section
// a map belongs to; mutates `sections` in place, same as the legacy loop.
function resolveSection(
    map: DraftMap,
    sections: PoolSection[]
): { sectionId: string; inheritMods: boolean | undefined } {
    if (
        map.sectionId !== undefined &&
        sections.some((section) => section.id === map.sectionId)
    ) {
        return { sectionId: map.sectionId, inheritMods: map.inheritMods };
    }
    const name = String(
        map.section ??
            (map.code === undefined
                ? undefined
                : withoutTrailingDigits(map.code)) ??
            'Карты'
    );
    let section = sections.find((candidate) => candidate.name === name);
    if (!section) {
        section = {
            id: `s${sections.length + 1}`,
            name,
            requiredMods: [],
            allowedMods: []
        };
        sections.push(section);
    }
    return { sectionId: section.id, inheritMods: false };
}

// legacy/editor/model.js:56-75.
export function editablePool(input: PoolDraft): EditablePool {
    const pool = structuredClone(input);
    ensure(
        pool.maps.length <= MAX_POOL_MAPS,
        `Не более ${MAX_POOL_MAPS} карт в плейлисте.`
    );

    const sections: PoolSection[] = (pool.sections ?? []).map((section) => ({
        ...section,
        requiredMods: section.requiredMods ?? [],
        allowedMods: section.allowedMods ?? []
    }));
    ensure(sections.length <= MAX_SECTIONS, `Не более ${MAX_SECTIONS} секций.`);

    const maps = pool.maps.map((map) => {
        const { sectionId, inheritMods } = resolveSection(map, sections);
        return {
            ...map,
            sectionId,
            inheritMods,
            requiredMods: map.requiredMods ?? [],
            allowedMods: map.allowedMods ?? []
        };
    });

    return { ...pool, sections: sortedSections(sections), maps };
}

// legacy/editor/model.js:76-89.
export function materializePool(input: PoolDraft): Pool {
    const pool = editablePool(input);
    ensure(
        pool.sections.length <= MAX_SECTIONS,
        `Не более ${MAX_SECTIONS} секций.`
    );
    ensure(
        new Set(pool.sections.map((section) => section.id)).size ===
            pool.sections.length,
        'Повторяются ID секций.'
    );
    for (const section of pool.sections) {
        ensure(
            section.id.length <= MAX_SECTION_NAME_LENGTH &&
                section.name.trim().length > 0 &&
                section.name.length <= MAX_SECTION_NAME_LENGTH,
            `У каждой секции должно быть имя до ${MAX_SECTION_NAME_LENGTH} символов.`
        );
    }
    ensure(
        pool.maps.length <= MAX_POOL_MAPS,
        `Не более ${MAX_POOL_MAPS} карт в плейлисте.`
    );

    const maps: PoolMap[] = pool.maps.map((map) => {
        ensure(typeof map.code === 'string', 'Неверный код карты.');
        // Guaranteed by editablePool: every map.sectionId names an entry it
        // just produced in `pool.sections`.
        const section = pool.sections.find(
            (candidate) => candidate.id === map.sectionId
        )!;
        return {
            ...map,
            code: map.code,
            beatmapId: parseBeatmapId(map.beatmapId),
            section: section.name,
            requiredMods: map.inheritMods
                ? structuredClone(section.requiredMods)
                : map.requiredMods,
            allowedMods: map.inheritMods
                ? structuredClone(section.allowedMods)
                : map.allowedMods
        };
    });

    return { ...pool, sections: pool.sections, maps };
}
