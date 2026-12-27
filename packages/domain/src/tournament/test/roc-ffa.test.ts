import { describe, expect, it } from 'vitest';

import {
    type RocFfaState,
    createRocFfa,
    reduceRocFfa,
    rocFfaCommandSchema,
    rocFfaSetupSchema
} from '../index';

const SETUP = {
    players: [101, 202, 303, 404] as [number, number, number, number],
    mapCodes: ['NM1', 'NM2', 'NM3', 'HD1', 'HD2', 'HR1', 'DT1', 'DT2'],
    tiebreakerCode: 'TB'
};
const [A, B, C, D] = SETUP.players;
const MAP_ORDER = [A, B, C, D, D, C, B, A];
const STANDARD_SCORES = [400, 300, 200, 100];

function mapResult(state: RocFfaState, scores: readonly (number | null)[]) {
    const { step } = state;
    if (step.phase !== 'playing' && step.phase !== 'tiebreaker') {
        throw new Error('Expected a map result phase');
    }
    const ids = step.phase === 'playing' ? SETUP.players : step.osuIds;
    return reduceRocFfa(state, {
        type: 'recordMapResult',
        mapCode: step.mapCode,
        scores: ids
            .map((osuId, index) => ({ osuId, score: scores[index]! }))
            .toReversed()
    });
}

function playMaps(scoreForMap: (index: number) => readonly (number | null)[]) {
    let state = createRocFfa(SETUP);
    for (const [index, mapCode] of SETUP.mapCodes.entries()) {
        expect(state.step).toEqual({ phase: 'pick', osuId: MAP_ORDER[index] });
        const picked = reduceRocFfa(state, {
            type: 'pick',
            osuId: MAP_ORDER[index]!,
            mapCode
        });
        expect(picked.step).toEqual({ phase: 'playing', mapCode });
        state = mapResult(picked, scoreForMap(index));
    }
    return state;
}

describe('ROC four-player FFA', () => {
    it('plays all eight picks in snake order and returns two qualifiers and two eliminated players', () => {
        const match = playMaps(() => STANDARD_SCORES);
        expect(match.results.map(({ mapCode }) => mapCode)).toEqual(
            SETUP.mapCodes
        );
        expect(match.standings).toEqual([
            { osuIds: [A], points: 80 },
            { osuIds: [B], points: 56 },
            { osuIds: [C], points: 40 },
            { osuIds: [D], points: 24 }
        ]);
        expect(match.step).toEqual({
            phase: 'finished',
            qualified: [A, B],
            eliminated: [C, D]
        });
        expect(() =>
            reduceRocFfa(match, { type: 'pick', osuId: A, mapCode: 'TB' })
        ).toThrow();
    });

    it('awards DNF no points while ranking a completed score of zero', () => {
        const match = playMaps(() => [300, null, 0, 100]);
        expect(match.standings).toEqual([
            { osuIds: [A], points: 80 },
            { osuIds: [D], points: 56 },
            { osuIds: [C], points: 40 },
            { osuIds: [B], points: 0 }
        ]);
        expect(match.step).toEqual({
            phase: 'finished',
            qualified: [A, D],
            eliminated: [C, B]
        });
    });

    it('shares the occupied points across players with equal map scores, with exact accumulated ranking', () => {
        const match = playMaps(() => [200, 200, 200, 100]);
        expect(match.standings).toEqual([
            { osuIds: [A, B, C], points: 176 / 3 },
            { osuIds: [D], points: 24 }
        ]);
        expect(match.step).toEqual({
            phase: 'tiebreaker',
            mapCode: 'TB',
            osuIds: [A, B, C],
            freeMod: true
        });

        const allTied = playMaps(() => [100, 100, 100, 100]);
        expect(allTied.standings).toEqual([
            { osuIds: [A, B, C, D], points: 50 }
        ]);
    });

    it('plays a FreeMod TB for second place and keeps regular points after the TB', () => {
        const match = playMaps((index) =>
            index < 4 ? STANDARD_SCORES : [400, 200, 300, 100]
        );
        expect(match.standings).toEqual([
            { osuIds: [A], points: 80 },
            { osuIds: [B, C], points: 48 },
            { osuIds: [D], points: 24 }
        ]);
        expect(match.step).toEqual({
            phase: 'tiebreaker',
            mapCode: 'TB',
            osuIds: [B, C],
            freeMod: true
        });
        expect(() =>
            reduceRocFfa(match, {
                type: 'recordMapResult',
                mapCode: 'TB',
                scores: [
                    { osuId: A, score: 999 },
                    { osuId: C, score: 100 }
                ]
            })
        ).toThrow();
        const finished = mapResult(match, [null, 0]);
        expect(finished.results).toHaveLength(8);
        expect(finished.tiebreakerResult).toEqual({
            mapCode: 'TB',
            scores: [
                { osuId: B, score: null },
                { osuId: C, score: 0 }
            ]
        });
        expect(finished.standings.map(({ points }) => points)).toEqual([
            80, 48, 48, 24
        ]);
        expect(finished.step).toEqual({
            phase: 'finished',
            qualified: [A, C],
            eliminated: [B, D]
        });
        expect(match.tiebreakerResult).toBeNull();
    });

    it('breaks a tie for first place and preserves a tie confined to places three and four', () => {
        const match = playMaps((index) =>
            index < 4 ? [400, 300, 100, 100] : [300, 400, 100, 100]
        );
        expect(match.step).toEqual({
            phase: 'tiebreaker',
            mapCode: 'TB',
            osuIds: [A, B],
            freeMod: true
        });
        const finished = mapResult(match, [100, 200]);
        expect(finished.step).toEqual({
            phase: 'finished',
            qualified: [B, A],
            eliminated: [C, D]
        });
        expect(finished.standings.at(-1)).toEqual({
            osuIds: [C, D],
            points: 32
        });
        expect(playMaps(() => [400, 300, 100, 100]).step.phase).toBe(
            'finished'
        );
    });

    it('requires the referee to resolve a material tie remaining after TB', () => {
        const match = playMaps(() => [200, 200, 200, 100]);
        const review = mapResult(match, [500, 100, 100]);
        expect(review.step).toEqual({
            phase: 'tiebreakerReview',
            osuIds: [A, B, C]
        });
        expect(() =>
            reduceRocFfa(review, {
                type: 'resolveTiebreaker',
                osuIds: [B, A, C]
            })
        ).toThrow();
        expect(() =>
            reduceRocFfa(review, {
                type: 'resolveTiebreaker',
                osuIds: [A, A, C]
            })
        ).toThrow();
        expect(() =>
            reduceRocFfa(match, {
                type: 'resolveTiebreaker',
                osuIds: [A, B, C]
            })
        ).toThrow();
        expect(
            reduceRocFfa(review, {
                type: 'resolveTiebreaker',
                osuIds: [A, C, B]
            }).step
        ).toEqual({
            phase: 'finished',
            qualified: [A, C],
            eliminated: [B, D]
        });
    });

    it('accepts a TB that decides first and second while leaving lower places tied', () => {
        const match = playMaps(() => [200, 200, 200, 200]);
        const finished = mapResult(match, [400, 300, 100, 100]);
        expect(finished.step).toEqual({
            phase: 'finished',
            qualified: [A, B],
            eliminated: [C, D]
        });
        expect(finished.standings.at(-1)).toEqual({
            osuIds: [C, D],
            points: 50
        });
    });

    it('rejects invalid setup, wrong turns, stale results and duplicate players', () => {
        expect(
            rocFfaSetupSchema.safeParse({ ...SETUP, players: [A, A, C, D] })
                .success
        ).toBe(false);
        expect(
            rocFfaSetupSchema.safeParse({
                ...SETUP,
                mapCodes: [...SETUP.mapCodes, 'TB']
            }).success
        ).toBe(false);
        expect(
            rocFfaSetupSchema.safeParse({ ...SETUP, mapCodes: [] }).success
        ).toBe(false);
        expect(
            rocFfaCommandSchema.safeParse({
                type: 'recordMapResult',
                mapCode: 'NM1',
                scores: [
                    { osuId: A, score: -1 },
                    { osuId: B, score: null }
                ]
            }).success
        ).toBe(false);
        const initial = createRocFfa(SETUP);
        for (const [osuId, mapCode] of [
            [B, 'NM1'],
            [A, 'TB'],
            [A, 'unknown']
        ] as const) {
            expect(() =>
                reduceRocFfa(initial, { type: 'pick', osuId, mapCode })
            ).toThrow();
        }
        const playing = reduceRocFfa(initial, {
            type: 'pick',
            osuId: A,
            mapCode: 'NM1'
        });
        const duplicates = {
            type: 'recordMapResult',
            mapCode: 'NM1',
            scores: [
                { osuId: A, score: 400 },
                { osuId: B, score: 300 },
                { osuId: C, score: 200 },
                { osuId: C, score: 100 }
            ]
        } as const;
        expect(() =>
            reduceRocFfa(playing, {
                ...duplicates,
                scores: [...duplicates.scores]
            })
        ).toThrow();
        const score = {
            type: 'recordMapResult',
            mapCode: 'NM1',
            scores: [
                { osuId: A, score: 400 },
                { osuId: B, score: 300 },
                { osuId: C, score: 200 },
                { osuId: D, score: 100 }
            ]
        } satisfies Parameters<typeof reduceRocFfa>[1];
        expect(() => reduceRocFfa(initial, score)).toThrow();
        const next = reduceRocFfa(playing, score);
        expect(
            reduceRocFfa(playing, {
                ...score,
                scores: score.scores.toReversed()
            })
        ).toEqual(next);
        expect(() =>
            reduceRocFfa(next, { type: 'pick', osuId: B, mapCode: 'NM1' })
        ).toThrow();
        const secondMap = reduceRocFfa(next, {
            type: 'pick',
            osuId: B,
            mapCode: 'NM2'
        });
        expect(() => reduceRocFfa(secondMap, score)).toThrow();
        expect(initial.step).toEqual({ phase: 'pick', osuId: A });
        expect(initial.results).toEqual([]);
    });
});
