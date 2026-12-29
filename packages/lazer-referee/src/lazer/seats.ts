import { ensure } from '@lazer-mm/domain';

import type { TransportMatch } from './transport';
import type { RoomEvidence } from './wire';

export const MIN_PLAYER_COUNT = 2;
export const MAX_PLAYER_COUNT = 4;
const DEFAULT_PLAYER_COUNT = 2;
export const MAX_ROOM_SEATS = 16;

type RoomLayout = Pick<
    TransportMatch,
    'allowedStreamerOsuIds' | 'externalRoomOwnerOsuId' | 'streamerSeats'
> & {
    playerCount?: number;
};

type RoomSeatLayout = {
    slots: readonly (number | null)[] | undefined;
    layout: RoomLayout;
};

const resolvedPlayerCount = (layout: Pick<RoomLayout, 'playerCount'>) => {
    const count = layout.playerCount ?? DEFAULT_PLAYER_COUNT;
    ensure(
        Number.isInteger(count) &&
            count >= MIN_PLAYER_COUNT &&
            count <= MAX_PLAYER_COUNT,
        'Число игроков в комнате должно быть от 2 до 4.'
    );
    return count;
};

export const minRoomSeats = (layout: Pick<RoomLayout, 'playerCount'> = {}) =>
    resolvedPlayerCount(layout) + 2;

const externalRefereeSlot = (layout: Pick<RoomLayout, 'playerCount'>) =>
    resolvedPlayerCount(layout) + 1;

export const spectatorSlotOffset = (layout: RoomLayout) => {
    const externalSlot = externalRefereeSlot(layout);
    return layout.externalRoomOwnerOsuId === undefined
        ? externalSlot
        : externalSlot + 1;
};

export const getRoomSeatCount = (layout: RoomLayout) =>
    Math.min(
        MAX_ROOM_SEATS,
        Math.max(
            minRoomSeats(layout),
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
        : length >= minRoomSeats(layout) && length <= MAX_ROOM_SEATS;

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
                ? {
                      externalRoomOwnerOsuId: layout.externalRoomOwnerOsuId,
                      playerCount: layout.playerCount
                  }
                : layout
    }) ||
    (user?.role === 'referee' &&
        user.userId === layout.externalRoomOwnerOsuId &&
        slots !== undefined &&
        hasExpectedRoomSeats(slots.length, layout) &&
        slots[externalRefereeSlot(layout)] === user.userId);

export type SeatPlanInput = RoomLayout & {
    slots: readonly (number | null)[];
    playerIds: readonly number[];
    spectatingPlayerIds?: readonly number[];
    refereeId: number;
    userIds: readonly number[];
    refereeIds: readonly number[];
};

export type SeatAction =
    | { type: 'done' }
    | { type: 'resize'; length: number }
    | { type: 'move'; userId: number; slot: number };

const buildPrimaryTargets = ({
    slots,
    playerIds,
    userIds,
    spectatingPlayers,
    refereeId,
    refereeIds,
    externalRoomOwnerOsuId,
    isExternalReferee
}: {
    slots: readonly (number | null)[];
    playerIds: readonly number[];
    userIds: readonly number[];
    spectatingPlayers: ReadonlySet<number>;
    refereeId: number;
    refereeIds: readonly number[];
    externalRoomOwnerOsuId: number | undefined;
    isExternalReferee: boolean;
}): (number | null)[] => {
    const target: (number | null)[] = [
        ...playerIds.map((id, index) => {
            if (spectatingPlayers.has(id)) return null;
            if (userIds.includes(id)) return id;
            // Preserve an absent player already holding their own locked seat so
            // nextSeatAction does not try to MoveUser an absent player or fail.
            return slots[index] === id ? id : null;
        }),
        refereeId
    ];
    if (isExternalReferee && externalRoomOwnerOsuId !== undefined) {
        const ownerSlot = playerIds.length + 1;
        target.push(
            refereeIds.includes(externalRoomOwnerOsuId) ||
                slots[ownerSlot] === externalRoomOwnerOsuId
                ? externalRoomOwnerOsuId
                : null
        );
    }
    return target;
};

export const planSeats = ({
    slots,
    playerIds,
    spectatingPlayerIds,
    refereeId,
    userIds,
    refereeIds,
    externalRoomOwnerOsuId,
    streamerSeats,
    allowedStreamerOsuIds
}: SeatPlanInput) => {
    const playerCount = resolvedPlayerCount({ playerCount: playerIds.length });
    ensure(
        new Set(playerIds).size === playerCount,
        'Игроки в комнате должны быть уникальны.'
    );
    const layout: RoomLayout = {
        playerCount,
        streamerSeats,
        externalRoomOwnerOsuId,
        allowedStreamerOsuIds
    };
    const minSeats = minRoomSeats(layout);
    const capacity =
        allowedStreamerOsuIds === undefined
            ? getRoomSeatCount(layout)
            : slots.length;
    ensure(
        slots.length >= minSeats &&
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
    const spectatingPlayers = new Set(spectatingPlayerIds);
    const isExternalReferee =
        externalRoomOwnerOsuId !== undefined &&
        (streamerSeats !== undefined ||
            allowedStreamerOsuIds !== undefined ||
            occupants.has(externalRoomOwnerOsuId));
    const target = buildPrimaryTargets({
        slots,
        playerIds,
        userIds,
        spectatingPlayers,
        refereeId,
        refereeIds,
        externalRoomOwnerOsuId,
        isExternalReferee
    });
    const allowedStreamers = new Set(allowedStreamerOsuIds);
    const isAllowedAbsentGuest = (id: number) =>
        !userIds.includes(id) &&
        (allowedStreamers.has(id) ||
            (isExternalReferee && id === externalRoomOwnerOsuId));
    const spectators = userIds.filter(
        (id) =>
            (!players.has(id) || spectatingPlayers.has(id)) &&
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
            (id) =>
                players.has(id) ||
                id === refereeId ||
                userIds.includes(id) ||
                isAllowedAbsentGuest(id)
        ),
        'Неизвестный пользователь в местах комнаты.'
    );
    const retained = slots
        .slice(target.length, capacity)
        .map((id) =>
            id !== null && (spectatorSet.has(id) || isAllowedAbsentGuest(id))
                ? id
                : null
        );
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
