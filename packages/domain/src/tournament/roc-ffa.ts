import { z } from 'zod';

import { ensure } from '../errors';

/* eslint-disable no-magic-numbers -- Fixed ROC draft and placement rules. */
const PICK_ORDER = [0, 1, 2, 3, 3, 2, 1, 0] as const;
const PLACE_POINTS = [10, 7, 5, 3] as const;
/* eslint-enable no-magic-numbers */
const PLAYER_COUNT = PLACE_POINTS.length;
// A tie can split any run of places between one, two, three or four players.
const POINT_UNITS = 12;
const QUALIFIED_COUNT = 2;
const osuId = z.int().positive();
const mapCode = z
    .string()
    .min(1)
    .refine((code) => code.trim() === code);

export const rocFfaSetupSchema = z
    .strictObject({
        // Descending roll order; the caller supplies the eligible maps after bans.
        players: z.tuple([osuId, osuId, osuId, osuId]),
        mapCodes: z.array(mapCode).min(PICK_ORDER.length),
        tiebreakerCode: mapCode
    })
    .refine(({ players }) => new Set(players).size === players.length)
    .refine(
        ({ mapCodes, tiebreakerCode }) =>
            new Set([...mapCodes, tiebreakerCode]).size === mapCodes.length + 1
    );
export type RocFfaSetup = z.infer<typeof rocFfaSetupSchema>;

const scoreSchema = z.strictObject({
    osuId,
    // null is DNF. A finished score of zero still occupies a place.
    score: z.int().nonnegative().nullable()
});
export const rocFfaCommandSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('pick'), osuId, mapCode }),
    z.strictObject({
        type: z.literal('recordMapResult'),
        mapCode,
        scores: z.array(scoreSchema).min(2).max(PLAYER_COUNT)
    }),
    z.strictObject({
        type: z.literal('resolveTiebreaker'),
        osuIds: z.array(osuId).min(2).max(PLAYER_COUNT)
    })
]);
export type RocFfaCommand = z.infer<typeof rocFfaCommandSchema>;

type Score = Readonly<z.infer<typeof scoreSchema>>;
type MapResult = Readonly<{ mapCode: string; scores: readonly Score[] }>;
type Standing = Readonly<{ osuIds: readonly number[]; points: number }>;
type Step =
    | Readonly<{ phase: 'pick'; osuId: number }>
    | Readonly<{ phase: 'playing'; mapCode: string }>
    | Readonly<{
          phase: 'tiebreaker';
          mapCode: string;
          osuIds: readonly number[];
          freeMod: true;
      }>
    | Readonly<{ phase: 'tiebreakerReview'; osuIds: readonly number[] }>
    | Readonly<{
          phase: 'finished';
          qualified: readonly number[];
          eliminated: readonly number[];
      }>;

export type RocFfaState = Readonly<{
    players: Readonly<RocFfaSetup['players']>;
    mapCodes: readonly string[];
    tiebreakerCode: string;
    step: Step;
    results: readonly MapResult[];
    standings: readonly Standing[];
    tiebreakerResult: MapResult | null;
}>;

export function createRocFfa(setup: RocFfaSetup): RocFfaState {
    const { players, mapCodes, tiebreakerCode } =
        rocFfaSetupSchema.parse(setup);
    return {
        players,
        mapCodes,
        tiebreakerCode,
        step: { phase: 'pick', osuId: players[0] },
        results: [],
        standings: [{ osuIds: players.toSorted((a, b) => a - b), points: 0 }],
        tiebreakerResult: null
    };
}

function rankGroups(entries: readonly (readonly [number, number])[]) {
    const groups: { value: number; osuIds: number[] }[] = [];
    for (const [id, value] of entries.toSorted(
        ([idA, valueA], [idB, valueB]) => valueB - valueA || idA - idB
    )) {
        const last = groups.at(-1);
        if (last?.value === value) last.osuIds.push(id);
        else groups.push({ value, osuIds: [id] });
    }
    return groups;
}

function calculateStandings(
    players: readonly number[],
    results: readonly MapResult[]
): Standing[] {
    const units = new Map(players.map((id) => [id, 0]));
    for (const { scores } of results) {
        const groups = rankGroups(
            scores.flatMap(({ osuId, score }) =>
                score === null ? [] : [[osuId, score]]
            )
        );
        let place = 0;
        for (const { osuIds } of groups) {
            const nextPlace = place + osuIds.length;
            const total = PLACE_POINTS.slice(place, nextPlace).reduce(
                (sum, points) => sum + points,
                0
            );
            const share = (total * POINT_UNITS) / osuIds.length;
            for (const id of osuIds) units.set(id, units.get(id)! + share);
            place = nextPlace;
        }
    }
    return rankGroups([...units]).map(({ value, osuIds }) => ({
        points: value / POINT_UNITS,
        osuIds
    }));
}

function finish(state: RocFfaState): RocFfaState {
    const ordered = state.standings.flatMap(({ osuIds }) => osuIds);
    return {
        ...state,
        step: {
            phase: 'finished',
            qualified: ordered.slice(0, QUALIFIED_COUNT),
            eliminated: ordered.slice(QUALIFIED_COUNT)
        }
    };
}

function contestedStanding(standings: readonly Standing[]): number {
    // A tie can affect first place itself or the second qualifying place.
    const index = standings[0]!.osuIds.length > 1 ? 0 : 1;
    return (standings[index]?.osuIds.length ?? 0) > 1 ? index : -1;
}

function reorderTiebreakerGroup(
    standings: readonly Standing[],
    groups: readonly (readonly number[])[]
): Standing[] {
    const index = contestedStanding(standings);
    const points = standings[index]!.points;
    return standings.toSpliced(
        index,
        1,
        ...groups.map((osuIds) => ({ osuIds, points }))
    );
}

function recordMapResult(
    state: RocFfaState,
    command: Extract<RocFfaCommand, { type: 'recordMapResult' }>
): RocFfaState {
    const { step } = state;
    ensure(
        step.phase === 'playing' || step.phase === 'tiebreaker',
        'Нет карты FFA для записи результата.'
    );
    ensure(
        command.mapCode === step.mapCode,
        'Результат относится к другой карте FFA.'
    );
    const expected = step.phase === 'playing' ? state.players : step.osuIds;
    const scores = new Map(
        command.scores.map(({ osuId, score }) => [osuId, score])
    );
    ensure(
        command.scores.length === expected.length &&
            expected.every((id) => scores.has(id)),
        'Для результата FFA нужен один скор или DNF от каждого ожидаемого игрока.'
    );
    const result = {
        mapCode: step.mapCode,
        scores: expected.map((id) => ({
            osuId: id,
            score: scores.get(id) ?? null
        }))
    };

    if (step.phase === 'tiebreaker') {
        const next = { ...state, tiebreakerResult: result };
        const groups = rankGroups(
            [...scores].map(([id, score]) => [id, score ?? -1])
        );
        // Replace only the group tied on match points. A lower, irrelevant tie can remain.
        const preview = reorderTiebreakerGroup(
            state.standings,
            groups.map(({ osuIds }) => osuIds)
        );
        if (contestedStanding(preview) >= 0) {
            return {
                ...next,
                step: { phase: 'tiebreakerReview', osuIds: step.osuIds }
            };
        }
        return finish({ ...next, standings: preview });
    }

    const results = [...state.results, result];
    const standings = calculateStandings(state.players, results);
    const next = { ...state, results, standings };
    const nextPicker = PICK_ORDER[results.length];
    if (nextPicker !== undefined) {
        return {
            ...next,
            step: { phase: 'pick', osuId: state.players[nextPicker] }
        };
    }
    const index = contestedStanding(standings);
    if (index === -1) return finish(next);
    return {
        ...next,
        step: {
            phase: 'tiebreaker',
            mapCode: state.tiebreakerCode,
            freeMod: true,
            osuIds: standings[index]!.osuIds
        }
    };
}

export function reduceRocFfa(
    state: RocFfaState,
    input: RocFfaCommand
): RocFfaState {
    const command = rocFfaCommandSchema.parse(input);
    const { step } = state;
    switch (command.type) {
        case 'pick': {
            ensure(
                step.phase === 'pick' && step.osuId === command.osuId,
                'Сейчас другой ход FFA.'
            );
            ensure(
                state.mapCodes.includes(command.mapCode),
                'Карта недоступна для пика FFA.'
            );
            ensure(
                !state.results.some(
                    ({ mapCode }) => mapCode === command.mapCode
                ),
                'Карта FFA уже сыграна.'
            );
            return {
                ...state,
                step: { phase: 'playing', mapCode: command.mapCode }
            };
        }
        case 'recordMapResult': {
            return recordMapResult(state, command);
        }
        case 'resolveTiebreaker': {
            ensure(
                step.phase === 'tiebreakerReview' && state.tiebreakerResult,
                'Тайбрейк FFA не требует решения судьи.'
            );
            const { osuIds } = command;
            const unique = new Set(osuIds);
            ensure(
                unique.size === osuIds.length &&
                    unique.size === step.osuIds.length &&
                    step.osuIds.every((id) => unique.has(id)),
                'Укажите порядок всех игроков тайбрейка FFA.'
            );
            const scores = new Map(
                state.tiebreakerResult.scores.map(({ osuId, score }) => [
                    osuId,
                    score ?? -1
                ])
            );
            ensure(
                osuIds.every(
                    (id, index) =>
                        index === 0 ||
                        scores.get(osuIds[index - 1]!)! >= scores.get(id)!
                ),
                'Решение судьи может менять порядок только при равных скорах тайбрейка.'
            );
            return finish({
                ...state,
                standings: reorderTiebreakerGroup(
                    state.standings,
                    osuIds.map((id) => [id])
                )
            });
        }
    }
}
