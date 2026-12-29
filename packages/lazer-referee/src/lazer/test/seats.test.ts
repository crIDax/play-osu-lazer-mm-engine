import { describe, expect, it } from 'vitest';

import {
    getRoomSeatCount,
    isGuestSeat,
    isSpectatorSeat,
    nextSeatAction,
    planSeats
} from '../seats';

const STEP_LIMIT = 16;

const permutations = <T>(values: readonly T[]): T[][] =>
    values.length === 0
        ? [[]]
        : values.flatMap((value, index_) =>
              permutations(
                  values.filter((_, candidate) => candidate !== index_)
              ).map((rest) => [value, ...rest])
          );

const convergeSeats = (
    slots: (number | null)[],
    target: readonly (number | null)[]
) => {
    let usedTemporarySlot = false;
    for (let step = 0; step < STEP_LIMIT; step++) {
        const action = nextSeatAction(slots, target);
        if (action.type === 'done')
            return { slots, steps: step + 1, usedTemporarySlot };
        if (action.type === 'resize') {
            if (action.length > target.length) {
                usedTemporarySlot = true;
                slots.push(null);
            } else slots.length = target.length;
            continue;
        }
        const oldSlot = slots.indexOf(action.userId);
        expect(slots[action.slot]).toBeNull();
        slots[oldSlot] = null;
        slots[action.slot] = action.userId;
    }
    throw new Error('Seat convergence exceeded its step bound.');
};

describe('planSeats', () => {
    it('plans all player/referee seat orders with one spectator or empty slot', () => {
        for (const spectator of [null, 4]) {
            for (const slots of permutations([1, 2, 3, spectator])) {
                const userIds = spectator === null ? [1, 2, 3] : [1, 2, 3, 4];
                const target = planSeats({
                    slots,
                    playerIds: [1, 2],
                    refereeId: 3,
                    userIds,
                    refereeIds: [3]
                }).target;
                const result = convergeSeats([...slots], target);
                expect(result.slots).toEqual([1, 2, 3, spectator]);
            }
        }
    });

    it('rejects unknown occupants and missing referee evidence', () => {
        expect(() =>
            planSeats({
                slots: [1, 2, 3, 4],
                playerIds: [1, 2],
                refereeId: 3,
                userIds: [1, 2, 4],
                refereeIds: []
            })
        ).toThrow(/referee/i);
        expect(() =>
            planSeats({
                slots: [1, 2, 3, 9],
                playerIds: [1, 2],
                refereeId: 3,
                userIds: [1, 2, 8, 9],
                refereeIds: [3]
            })
        ).toThrow(/зритель/i);
    });

    it('converges every full permutation using only one temporary fifth slot', () => {
        let neededTemporarySlot = false;
        for (const initial of permutations([1, 2, 3, 4])) {
            const slots: (number | null)[] = [...initial];
            const result = convergeSeats(slots, [1, 2, 3, 4]);
            neededTemporarySlot ||= result.usedTemporarySlot;
            expect(result.steps).toBeLessThan(STEP_LIMIT);
            expect(slots).toEqual([1, 2, 3, 4]);
        }
        expect(neededTemporarySlot).toBe(true);
    });
});

it('recognizes only the assigned external referee in the fourth seat', () => {
    const externalReferee = { userId: 4, role: 'referee' } as const;
    const slots = [1, 2, 3, 4];
    expect(
        isGuestSeat(externalReferee, {
            slots,
            layout: { externalRoomOwnerOsuId: 4 }
        })
    ).toBe(true);
    expect(
        isGuestSeat(externalReferee, {
            slots,
            layout: { externalRoomOwnerOsuId: 5 }
        })
    ).toBe(false);
    expect(isGuestSeat(externalReferee, { slots, layout: {} })).toBe(false);
    expect(
        isGuestSeat(externalReferee, {
            slots: [4, 2, 3, 1],
            layout: { externalRoomOwnerOsuId: 4 }
        })
    ).toBe(false);
});

it('reserves the external host seat before additional native spectator seats', () => {
    const layout = { streamerSeats: 2, externalRoomOwnerOsuId: 4 };
    const slots = [2, 1, 3, 5, 4, 6];
    const target = planSeats({
        ...layout,
        slots,
        playerIds: [1, 2],
        refereeId: 3,
        userIds: [1, 2, 3, 4, 5, 6],
        refereeIds: [3, 4]
    }).target;
    expect(convergeSeats(slots, target)).toMatchObject({
        slots: [1, 2, 3, 4, 5, 6],
        usedTemporarySlot: true
    });
    expect(
        getRoomSeatCount({ streamerSeats: 11, externalRoomOwnerOsuId: 4 })
    ).toBe(15);
    expect(getRoomSeatCount({ streamerSeats: 2 })).toBe(5);
    expect(getRoomSeatCount({})).toBe(4);
    expect(
        isSpectatorSeat(
            { userId: 6, role: 'spectator', status: 'spectating' },
            { slots, layout }
        )
    ).toBe(true);
    expect(
        isSpectatorSeat({ userId: 4, role: 'referee' }, { slots, layout })
    ).toBe(false);
});

it('keeps viewers in their existing slots when another spectator leaves', () => {
    const slots = [1, 2, 3, null, 5];
    const target = planSeats({
        streamerSeats: 2,
        slots,
        playerIds: [1, 2],
        refereeId: 3,
        userIds: [1, 2, 3, 5],
        refereeIds: [3]
    }).target;
    expect(target).toEqual(slots);
    expect(nextSeatAction(slots, target)).toEqual({ type: 'done' });
});

it('uses up to sixteen seats and never tries to grow a full room beyond that', () => {
    const ids = Array.from({ length: 16 }, (_, id) => id + 1);
    const allowedStreamerOsuIds = ids.slice(3);
    expect(getRoomSeatCount({ allowedStreamerOsuIds })).toBe(16);
    expect(
        getRoomSeatCount({
            externalRoomOwnerOsuId: 4,
            allowedStreamerOsuIds: ids.slice(4)
        })
    ).toBe(16);
    expect(() => nextSeatAction([2, 1, ...ids.slice(2)], ids)).toThrow(
        /свободное место/
    );
    const viewer = {
        userId: 16,
        role: 'spectator',
        status: 'spectating'
    } as const;
    expect(
        isSpectatorSeat(viewer, {
            slots: ids,
            layout: { allowedStreamerOsuIds }
        })
    ).toBe(true);
    expect(
        isSpectatorSeat(viewer, {
            slots: ids,
            layout: { allowedStreamerOsuIds: [] }
        })
    ).toBe(false);
});

it('keeps an absent allowed streamer locked slot settled without throwing', () => {
    const slots = [1, 2, 3, 55];
    const target = planSeats({
        slots,
        playerIds: [1, 2],
        refereeId: 3,
        userIds: [1, 2, 3],
        refereeIds: [3],
        allowedStreamerOsuIds: [55]
    }).target;
    expect(target).toEqual(slots);
    expect(nextSeatAction(slots, target)).toEqual({ type: 'done' });
});

it('preserves externalRoomOwnerOsuId in isGuestSeat fallback so slot 3 is not treated as a spectator seat', () => {
    const slots = [1, 2, 3, 55];
    expect(
        isGuestSeat(
            { userId: 55, role: 'spectator', status: 'spectating' },
            { slots, layout: { externalRoomOwnerOsuId: 4 } }
        )
    ).toBe(false);
    expect(
        isGuestSeat(
            { userId: 4, role: 'referee', status: 'idle' },
            { slots: [1, 2, 3, 4], layout: { externalRoomOwnerOsuId: 4 } }
        )
    ).toBe(true);
});

describe('4-player FFA seat planning', () => {
    it('computes 6 minimum seats and places 4 players, referee, and spectator cleanly', () => {
        const layout = { playerCount: 4 };
        expect(getRoomSeatCount(layout)).toBe(6);
        expect(
            getRoomSeatCount({ playerCount: 4, externalRoomOwnerOsuId: 60 })
        ).toBe(6);
        expect(
            getRoomSeatCount({
                playerCount: 4,
                externalRoomOwnerOsuId: 60,
                streamerSeats: 2
            })
        ).toBe(8);

        const slots: (number | null)[] = [14, 11, 99, 13, 12, 77];
        const target = planSeats({
            slots,
            playerIds: [11, 12, 13, 14],
            refereeId: 99,
            userIds: [11, 12, 13, 14, 99, 77],
            refereeIds: [99]
        }).target;
        expect(target).toEqual([11, 12, 13, 14, 99, 77]);
        const result = convergeSeats([...slots], target);
        expect(result.slots).toEqual([11, 12, 13, 14, 99, 77]);
        expect(
            isSpectatorSeat(
                { userId: 77, role: 'spectator', status: 'spectating' },
                { slots: result.slots, layout }
            )
        ).toBe(true);
    });

    it('seats partial 4-player FFA attendance and rejects duplicate or out-of-range player counts', () => {
        const target = planSeats({
            slots: [13, null, 99, 11, null, null],
            playerIds: [11, 12, 13, 14],
            refereeId: 99,
            userIds: [11, 13, 99],
            refereeIds: [99]
        }).target;
        expect(target).toEqual([11, null, 13, null, 99, null]);

        expect(() =>
            planSeats({
                slots: [11, 12, 13, 14, 99, null],
                playerIds: [11, 11, 13, 14],
                refereeId: 99,
                userIds: [11, 13, 14, 99],
                refereeIds: [99]
            })
        ).toThrow(/уникальн/i);

        expect(() => getRoomSeatCount({ playerCount: 5 })).toThrow(
            /от 2 до 4/i
        );
    });

    it('places external referee in slot 5 and streamers starting at slot 6 for 4-player FFA', () => {
        const layout = {
            playerCount: 4,
            externalRoomOwnerOsuId: 60,
            streamerSeats: 1
        };
        const slots: (number | null)[] = [11, 12, 13, 14, 99, 60, 77];
        expect(
            isGuestSeat(
                { userId: 60, role: 'referee', status: 'idle' },
                { slots, layout }
            )
        ).toBe(true);
        expect(
            isSpectatorSeat(
                { userId: 77, role: 'spectator', status: 'spectating' },
                { slots, layout }
            )
        ).toBe(true);
        expect(
            isSpectatorSeat(
                { userId: 60, role: 'referee', status: 'idle' },
                { slots, layout }
            )
        ).toBe(false);
    });

    it('keeps non-active tiebreaker players in spectator slots instead of moving them back to player slots', () => {
        const slots: (number | null)[] = [12, 11, null, null, 99, 13];
        const target = planSeats({
            slots,
            playerIds: [11, 12, 13, 14],
            spectatingPlayerIds: [13],
            refereeId: 99,
            userIds: [11, 12, 13, 99],
            refereeIds: [99]
        }).target;
        expect(target).toEqual([11, 12, null, null, 99, 13]);
        const result = convergeSeats([...slots], target);
        expect(result.slots).toEqual([11, 12, null, null, 99, 13]);
    });

    it('seats two spectating non-TB players and preserves an absent locked player slot in 7-slot FFA', () => {
        const twoSpecs = planSeats({
            slots: [12, 11, 13, 14, 99, null, null],
            playerIds: [11, 12, 13, 14],
            spectatingPlayerIds: [13, 14],
            streamerSeats: 2,
            refereeId: 99,
            userIds: [11, 12, 13, 14, 99],
            refereeIds: [99]
        }).target;
        expect(twoSpecs).toEqual([11, 12, null, null, 99, 13, 14]);
        expect(
            convergeSeats([12, 11, 13, 14, 99, null, null], twoSpecs).slots
        ).toEqual([11, 12, null, null, 99, 13, 14]);

        const absentLocked = planSeats({
            slots: [11, 12, null, 14, 99, 13, null],
            playerIds: [11, 12, 13, 14],
            spectatingPlayerIds: [13],
            streamerSeats: 2,
            refereeId: 99,
            userIds: [11, 12, 13, 99],
            refereeIds: [99]
        }).target;
        expect(absentLocked).toEqual([11, 12, null, 14, 99, 13, null]);
        expect(
            convergeSeats([11, 12, null, 14, 99, 13, null], absentLocked).slots
        ).toEqual([11, 12, null, 14, 99, 13, null]);
    });

    it('preserves an absent external room owner already seated in locked slot 3', () => {
        const slots: (number | null)[] = [11, 12, 99, 60, null];
        const target = planSeats({
            slots,
            playerIds: [11, 12],
            refereeId: 99,
            userIds: [11, 12, 99],
            refereeIds: [99],
            externalRoomOwnerOsuId: 60,
            streamerSeats: 1
        }).target;
        expect(target).toEqual([11, 12, 99, 60, null]);
        expect(convergeSeats([...slots], target).slots).toEqual([
            11,
            12,
            99,
            60,
            null
        ]);
    });
});
