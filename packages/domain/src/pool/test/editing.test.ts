import { describe, expect, it } from 'vitest';

import { DomainError } from '../../errors';
import { pilotPool } from '../../testing';
import { editablePool, materializePool, parseBeatmapId } from '../editing';
import type { PoolDraft } from '../pool-schema';

describe('parseBeatmapId', () => {
    // legacy/test/editor.test.js:31.
    it('reads a beatmapset link with a discipline anchor', () => {
        expect(
            parseBeatmapId('https://osu.ppy.sh/beatmapsets/123#mania/456')
        ).toBe(456);
    });

    it.each([
        ['123', 123],
        [' 456 ', 456],
        [789, 789],
        ['https://osu.ppy.sh/beatmaps/789', 789],
        ['https://osu.ppy.sh/b/789?mode=0', 789],
        ['https://osu.ppy.sh/beatmaps/789#osu', 789],
        ['https://osu.ppy.sh/beatmapsets/123#mania/456', 456]
    ])('reads %s', (value, id) => {
        expect(parseBeatmapId(value)).toBe(id);
    });

    it.each([
        'https://osu.ppy.sh/beatmapsets/123',
        // eslint-disable-next-line sonarjs/no-clear-text-protocols -- rejection case: parseBeatmapId requires https
        'http://osu.ppy.sh/beatmaps/1',
        'https://evil.example/456',
        'https://osu.ppy.sh/beatmaps/456x',
        'https://osu.ppy.sh/b/',
        'https://osu.ppy.sh/b/123/x',
        'https://osu.ppy.sh/beatmaps/123/x',
        '0',
        '-1',
        '1.5',
        '',
        '99999999999999999999'
    ])('rejects %s', (value) => {
        expect(() => parseBeatmapId(value)).toThrow(DomainError);
    });
});

describe('editablePool', () => {
    it('groups maps without a section by name and code prefix', () => {
        const pool = editablePool(pilotPool());
        expect(pool.sections.map(({ id, name }) => ({ id, name }))).toEqual([
            { id: 's1', name: 'NM' },
            { id: 's2', name: 'TB' }
        ]);
        expect(pool.maps.every((map) => map.inheritMods === false)).toBe(true);
        expect(pool.maps[8]?.sectionId).toBe('s2');
    });

    it('does not mutate its input', () => {
        const input: PoolDraft = pilotPool();
        const before = structuredClone(input);
        editablePool(input);
        expect(input).toEqual(before);
    });

    it('rejects more than 50 maps', () => {
        const input: PoolDraft = pilotPool();
        input.maps = Array.from({ length: 51 }, (_, index) => ({
            code: `NM${index}`,
            beatmapId: index + 1,
            requiredMods: [],
            allowedMods: []
        }));
        expect(() => editablePool(input)).toThrow(
            'Не более 50 карт в плейлисте.'
        );
    });
});

describe('materializePool', () => {
    it('copies section mods into inheriting maps and names sections', () => {
        const draft = editablePool(pilotPool());
        const [first] = draft.sections;
        if (!first) throw new Error('fixture has sections');
        first.requiredMods = [{ acronym: 'HD' }];
        const [map] = draft.maps;
        if (!map) throw new Error('fixture has maps');
        map.inheritMods = true;
        const pool = materializePool(draft);
        expect(pool.maps[0]?.requiredMods).toEqual([{ acronym: 'HD' }]);
        expect(pool.maps[0]?.section).toBe('NM');
        first.requiredMods.push({ acronym: 'HR' });
        expect(pool.maps[0]?.requiredMods).toEqual([{ acronym: 'HD' }]);
    });

    it('rejects duplicate section ids', () => {
        const draft: PoolDraft = pilotPool();
        draft.sections = [
            { id: 'x', name: 'NM' },
            { id: 'x', name: 'TB' }
        ];
        expect(() => materializePool(draft)).toThrow('Повторяются ID секций.');
    });

    it('rejects a blank section name', () => {
        const draft: PoolDraft = pilotPool();
        draft.sections = [{ id: 'x', name: '  ' }];
        draft.maps = draft.maps.map((map) => ({ ...map, sectionId: 'x' }));
        expect(() => materializePool(draft)).toThrow(
            'У каждой секции должно быть имя до 80 символов.'
        );
    });

    it('rejects a map without a code', () => {
        const draft: PoolDraft = pilotPool();
        draft.maps = [{ beatmapId: 1, requiredMods: [], allowedMods: [] }];
        expect(() => materializePool(draft)).toThrow('Неверный код карты.');
    });
});
