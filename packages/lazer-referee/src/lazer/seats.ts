import { ensure } from '@lazer-mm/domain';

import type { TransportMatch } from './transport';
import type { RoomEvidence } from './wire';

const MIN_ROOM_SEATS = 4;
export const MAX_ROOM_SEATS = 16;
const EXTERNAL_REFEREE_SLOT = 3;

type RoomLayout = Pick<
    TransportMatch,
    'allowedStreamerOsuIds' | 'externalRoomOwnerOsuId' | 'streamerSeats'
>;

type RoomSeatLayout = {
    slots: readonly (number | null)[] | undefined;
    layout: RoomLayout;
};

export const spectatorSlotOffset = (layout: RoomLayout) =>
    layout.externalRoomOwnerOsuId === undefined
        ? EXTERNAL_REFEREE_SLOT
        : EXTERNAL_REFEREE_SLOT + 1;

export const getRoomSeatCount = (layout: RoomLayout) =>
    Math.min(
        MAX_ROOM_SEATS,
        Math.max(
            MIN_ROOM_SEATS,
            spectatorSlotOffset(layout) +
                Math.max(
                    layout.streamerSeats ?? 0,
                    layout.allowedStreamerOsuIds?.length ?? 0
                )
        )
    );

export const hasExpectedRoomSeats = (length: number, layout: RoomLayout) =>
    layout.allowedStreamerOsuIds === undefined
        ? length === getRoomSeatCount(layout)
        : length >= MIN_ROOM_SEATS && length <= MAX_ROOM_SEATS;

export const isSpectatorSeat = (
    user:
        | Pick<RoomEvidence['users'][number], 'userId' | 'role' | 'status'>
        | undefined,
    { slots, layout }: RoomSeatLayout
) =>
    user?.role === 'spectator' &&
    user.status === 'spectating' &&
    (layout.allowedStreamerOsuIds?.includes(user.userId) ?? true) &&
    slots !== undefined &&
    hasExpectedRoomSeats(slots.length, layout) &&
    slots.slice(spectatorSlotOffset(layout)).includes(user.userId);

export const isGuestSeat = (
    user: RoomEvidence['users'][number] | undefined,
    { slots, layout }: RoomSeatLayout
) =>
    isSpectatorSeat(user, {
        slots,
        layout:
            layout.streamerSeats === undefined &&
            layout.allowedStreamerOsuIds === undefined
                ? {}
                : layout
    }) ||
    (user?.role === 'referee' &&
        user.userId === layout.externalRoomOwnerOsuId &&
        slots !== undefined &&
        hasExpectedRoomSeats(slots.length, layout) &&
        slots[EXTERNAL_REFEREE_SLOT] === user.userId);

export type SeatPlanInput = RoomLayout & {
    slots: readonly (number | null)[];
    playerIds: readonly [number, number];
    refereeId: number;
    userIds: readonly number[];
    refereeIds: readonly number[];
};

export type SeatAction =
    | { type: 'done' }
    | { type: 'resize'; length: number }
    | { type: 'move'; userId: number; slot: number };

export const planSeats = ({
    slots,
    playerIds,
    refereeId,
    userIds,
    refereeIds,
    externalRoomOwnerOsuId,
    streamerSeats,
    allowedStreamerOsuIds
}: SeatPlanInput) => {
    const capacity =
        allowedStreamerOsuIds === undefined
            ? getRoomSeatCount({ streamerSeats, externalRoomOwnerOsuId })
            : slots.length;
    ensure(
        slots.length >= MIN_ROOM_SEATS &&
            slots.length <= MAX_ROOM_SEATS &&
            (slots.length === capacity || slots.length === capacity + 1),
        'Вместимость комнаты не соответствует плану рассадки.'
    );
    ensure(
        refereeIds.includes(refereeId),
        'Нет подтверждённого referee в комнате.'
    );
    const occupants = new Set(slots.filter((id): id is number => id !== null));
    const players = new Set(playerIds);
    const isExternalReferee =
        externalRoomOwnerOsuId !== undefined &&
        (streamerSeats !== undefined ||
            allowedStreamerOsuIds !== undefined ||
            occupants.has(externalRoomOwnerOsuId));
    const target = [
        userIds.includes(playerIds[0]) ? playerIds[0] : null,
        userIds.includes(playerIds[1]) ? playerIds[1] : null,
        refereeId
    ];
    if (isExternalReferee)
        target.push(
            refereeIds.includes(externalRoomOwnerOsuId)
                ? externalRoomOwnerOsuId
                : null
        );
    const spectators = userIds.filter(
        (id) =>
            !players.has(id) &&
            id !== refereeId &&
            id !== externalRoomOwnerOsuId
    );
    const spectatorSet = new Set(spectators);
    ensure(
        spectators.length <= capacity - target.length &&
            spectators.every((id) => occupants.has(id)),
        'Неизвестный зритель в комнате или превышено число зрительских мест.'
    );
    ensure(
        [...occupants].every(
            (id) => players.has(id) || id === refereeId || userIds.includes(id)
        ),
        'Неизвестный пользователь в местах комнаты.'
    );
    const retained = slots
        .slice(target.length, capacity)
        .map((id) => (id !== null && spectatorSet.has(id) ? id : null));
    const alreadySeated = new Set(retained);
    const unseated = spectators.filter((id) => !alreadySeated.has(id));
    let next = 0;
    return {
        target: [
            ...target,
            ...retained.map((id) => id ?? unseated[next++] ?? null)
        ]
    };
};

export const nextSeatAction = (
    slots: readonly (number | null)[],
    target: readonly (number | null)[]
): SeatAction => {
    const settled = target.every((id, index) => slots[index] === id);
    if (settled)
        return slots.length === target.length
            ? { type: 'done' }
            : { type: 'resize', length: target.length };
    const index = target.findIndex(
        (id, slot) => id !== null && slots[slot] !== id
    );
    ensure(index !== -1, 'Рассадка комнаты не сошлась.');
    let destination = index;
    let userId = target[index];
    if (slots[index] !== null) {
        userId = slots[index];
        destination = slots.indexOf(null);
        if (destination === -1) {
            ensure(
                target.length < MAX_ROOM_SEATS,
                'Для перестановки нужно свободное место в комнате.'
            );
            return { type: 'resize', length: target.length + 1 };
        }
    }
    ensure(
        userId !== null && userId !== undefined,
        'Нет пользователя для рассадки.'
    );
    return { type: 'move', userId, slot: destination };
};
