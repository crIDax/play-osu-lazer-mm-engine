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
