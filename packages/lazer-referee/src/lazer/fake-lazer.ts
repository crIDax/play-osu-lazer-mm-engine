import { DEFAULT_MAX_CONCURRENT_ROOMS } from './live-lazer';
import type { MatchTransport, RoomUser, TransportMatch } from './transport';

interface FakeRoom {
    users: RoomUser[];
    playlistIds: number[];
}

export interface FakeLazerOptions {
    maxConcurrentRooms?: number;
}

export const createFakeLazer = (
    options: FakeLazerOptions = {}
): MatchTransport => {
    const maxConcurrentRooms =
        options.maxConcurrentRooms ?? DEFAULT_MAX_CONCURRENT_ROOMS;
    const rooms = new Map<number, FakeRoom>();
    let nextId = 1000;
    const requireRoom = (roomId: number) => {
        const room = rooms.get(roomId);
        if (!room) {
            throw new Error(`FakeLazer room ${roomId} does not exist`);
        }
        return room;
    };
    const transport: MatchTransport = {
        connected: true,
        chatConnected: true,
        refereeOsuId: 999_999,
        listRooms: async () => [...rooms.keys()],
        create: async (match: TransportMatch) => {
            if (rooms.size >= maxConcurrentRooms) {
                throw new Error(
                    `Concurrent owned room cap reached (max ${String(maxConcurrentRooms)}).`
                );
            }
            const roomId = ++nextId;
            rooms.set(roomId, {
                users: match.players.map(({ osuId }) => ({
                    userId: osuId,
                    status: 'idle'
                })),
                playlistIds: []
            });
            return roomId;
        },
        setup: async ({ roomId }) => {
            if (roomId === null) {
                throw new Error('FakeLazer room is missing');
            }
            requireRoom(roomId);
        },
        syncSeats: async () => {},
        users: (roomId) => rooms.get(roomId)?.users ?? [],
        apply: async ({ roomId }) => {
            if (roomId === null) {
                throw new Error('FakeLazer room is missing');
            }
            const room = requireRoom(roomId);
            const playlistId = ++nextId;
            room.playlistIds.push(playlistId);
            return playlistId;
        },
        start: async ({ roomId, playlistId }) => {
            if (roomId === null || playlistId === null) {
                throw new Error('FakeLazer room or playlist is missing');
            }
            const room = requireRoom(roomId);
            if (!room.playlistIds.includes(playlistId)) {
                throw new Error(
                    `FakeLazer playlist ${playlistId} does not exist`
                );
            }
        },
        close: async (roomId) => {
            requireRoom(roomId);
            rooms.delete(roomId);
        },
        invitePlayer: async (roomId) => {
            requireRoom(roomId);
        }
    };
    return transport;
};
