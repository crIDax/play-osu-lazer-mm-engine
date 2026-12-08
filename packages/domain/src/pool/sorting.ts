import { withoutTrailingDigits } from './trailing-digits';

// legacy/editor/model.js:6-17.

// Match the tournament site's section order; keep unknown section names in
// their original order.
const SECTION_ORDER = [
    'NM',
    'HD',
    'HR',
    'DT',
    'FM',
    'MM',
    'EZ',
    'FL',
    'RC',
    'HB',
    'LN',
    'SV',
    'LM'
] as const;

function sectionRank(name: string): number {
    if (name === 'TB') return SECTION_ORDER.length + 1;
    const index = SECTION_ORDER.indexOf(name as (typeof SECTION_ORDER)[number]);
    return index === -1 ? SECTION_ORDER.length : index;
}

const slotCollator = new Intl.Collator('en', { numeric: true });

export const sortedSections = <S extends { name: string }>(
    sections: readonly S[]
): S[] =>
    sections.toSorted((a, b) => sectionRank(a.name) - sectionRank(b.name));

interface SortableMap {
    code?: string;
    section?: string;
    sectionId?: string;
}

interface SortablePool<M extends SortableMap> {
    maps: readonly M[];
    sections?: readonly { id: string; name: string }[];
}

export function sortedMaps<M extends SortableMap>(
    pool: SortablePool<M>
): { map: M; index: number }[] {
    const name = (map: SortableMap): string =>
        map.section ?? withoutTrailingDigits(String(map.code ?? ''));
    const sections = pool.sections?.length
        ? sortedSections(pool.sections)
        : sortedSections(
              [...new Set(pool.maps.map((map) => name(map)))].map(
                  (sectionName) => ({ id: sectionName, name: sectionName })
              )
          );
    const positions = new Map<string, number>(
        sections.flatMap((section, index): [string, number][] => [
            [section.id, index],
            [section.name, index]
        ])
    );
    const position = (map: SortableMap): number =>
        positions.get(map.sectionId ?? name(map)) ?? Number.POSITIVE_INFINITY;
    return pool.maps
        .map((map, index) => ({ map, index }))
        .toSorted(
            (a, b) =>
                position(a.map) - position(b.map) ||
                slotCollator.compare(a.map.code ?? '', b.map.code ?? '')
        );
}
