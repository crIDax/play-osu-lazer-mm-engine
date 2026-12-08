import { describe, expect, it } from 'vitest';

import { sortedMaps, sortedSections } from '../sorting';

// legacy/test/editor.test.js:13-19.
describe('sortedSections and sortedMaps', () => {
    it('sorts all pools by the tournament section order without rearranging custom sections', () => {
        const sections = [
            'TB',
            'LN',
            'Custom B',
            'NM',
            'RC',
            'Custom A',
            'HB',
            'HD',
            'HR',
            'DT'
        ].map((name) => ({ id: name, name }));
        const pool = {
            sections,
            maps: [
                { code: 'LN10', sectionId: 'LN' },
                { code: 'TB', sectionId: 'TB' },
                { code: 'LN2', sectionId: 'LN' },
                { code: 'CB1', sectionId: 'Custom B' },
                { code: 'CA1', sectionId: 'Custom A' }
            ]
        };

        expect(sortedSections(sections).map((section) => section.name)).toEqual(
            [
                'NM',
                'HD',
                'HR',
                'DT',
                'RC',
                'HB',
                'LN',
                'Custom B',
                'Custom A',
                'TB'
            ]
        );
        expect(sortedMaps(pool).map(({ map }) => map.code)).toEqual([
            'LN2',
            'LN10',
            'CB1',
            'CA1',
            'TB'
        ]);
        expect(sections.map((section) => section.name).slice(0, 2)).toEqual([
            'TB',
            'LN'
        ]);
    });
});
