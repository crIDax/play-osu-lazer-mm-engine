import { describe, expect, it, vi } from 'vitest';

import { pilotPool } from '@lazer-mm/domain/testing';

import type { ChatSocket } from '../chat-session';
import type { HubConnection } from '../hub-session';
import { DEFAULT_MAX_CONCURRENT_ROOMS, createLiveLazer } from '../live-lazer';
import type { LazerRest } from '../rest';
import type { TransportMatch } from '../transport';

const REFEREE_OSU_ID = 9001;

const createStubSocket = (): ChatSocket =>
    ({
        readyState: 1,
        on: vi.fn(),
        off: vi.fn(),
        send: vi.fn(),
        ping: vi.fn(),
        terminate: vi.fn(),
        close: vi.fn()
    }) as unknown as ChatSocket;

const createRoomSnapshot = (roomId: number, name: string) => ({
    room_id: roomId,
    name,
    chat_channel_id: roomId + 10_000,
    users: [],
    referees: [{ user_id: REFEREE_OSU_ID }],
    playlist: [
        {
            id: roomId * 10,
            beatmap_id: 1,
            ruleset_id: 0,
            required_mods: [],
            allowed_mods: [],
            was_played: false
        }
    ],
    state: {
        name: 'Open',
        locked: false,
        slots: [null, null, null, null]
    }
});

const createMatch = (index: number): TransportMatch => ({
    id: `match-${String(index)}`,
    mode: 'osu',
    players: [
        { osuId: 100 + index * 2, name: `PlayerA${String(index)}` },
        { osuId: 101 + index * 2, name: `PlayerB${String(index)}` }
    ],
    pool: pilotPool(),
    roomId: null,
    current: 'NM1',
    playlistId: null,
    roomName: `play-osu.PRO: Test ${String(index)}`,
    score: [0, 0],
    bans: [],
    picks: [],
    attempts: []
});

describe('LiveLazer concurrent room cap', () => {
    it('enforces DEFAULT_MAX_CONCURRENT_ROOMS (4) and frees slots on close', async () => {
        const openRooms = new Map<
            number,
            ReturnType<typeof createRoomSnapshot>
        >();
        let nextRoomId = 2000;

        const hub: HubConnection = {
            state: 'Disconnected',
            start: vi.fn(async () => {
                hub.state = 'Connected';
            }),
            stop: vi.fn(async () => {
                hub.state = 'Disconnected';
            }),
            invoke: vi.fn(async (method: string, ...arguments_: unknown[]) => {
                if (method === 'ListRooms') {
                    return { room_ids: [...openRooms.keys()] };
                }
                if (method === 'MakeRoom') {
                    const request = arguments_[0] as { name: string };
                    const roomId = ++nextRoomId;
                    const snapshot = createRoomSnapshot(roomId, request.name);
                    openRooms.set(roomId, snapshot);
                    return snapshot;
                }
                if (method === 'CloseRoom') {
                    const roomId = arguments_[0] as number;
                    openRooms.delete(roomId);
                    return;
                }
                throw new Error(`Unexpected hub method: ${method}`);
            }),
            on: vi.fn(),
            off: vi.fn(),
            onreconnecting: vi.fn(),
            onreconnected: vi.fn(),
            onclose: vi.fn()
        };

        const rest: LazerRest = {
            me: vi.fn(async () => ({
                id: REFEREE_OSU_ID,
                username: 'RefereeBot'
            })),
            room: vi.fn(async (roomId: number) => ({
                id: roomId,
                name: openRooms.get(roomId)?.name ?? 'Room',
                userId: REFEREE_OSU_ID,
                status: 'idle',
                channelId: roomId + 10_000,
                endsAt: null
            })),
            history: vi.fn(),
            results: vi.fn(),
            channel: vi.fn(),
            sendMessage: vi.fn(),
            sendPrivateMessage: vi.fn()
        };

        const live = createLiveLazer({
            auth: { token: async () => 'test-token' },
            rest,
            clock: () => new Date(1_700_000_000_000),
            commandPaceMs: 0,
            hubFactory: () => hub,
            socketFactory: () => createStubSocket()
        });

        await live.connect();

        expect(DEFAULT_MAX_CONCURRENT_ROOMS).toBe(4);
        const roomIds: number[] = [];
        for (let index = 0; index < DEFAULT_MAX_CONCURRENT_ROOMS; index += 1) {
            roomIds.push(await live.create(createMatch(index)));
        }

        await expect(live.create(createMatch(99))).rejects.toThrow(
            /Concurrent owned room cap reached \(max 4\)/
        );
        await expect(live.makeRoom({ name: 'bypass-attempt' })).rejects.toThrow(
            /Concurrent owned room cap reached \(max 4\)/
        );

        await live.close(roomIds[0]!);
        const [firstConcurrent, secondConcurrent] = await Promise.allSettled([
            live.create(createMatch(100)),
            live.create(createMatch(101))
        ]);
        expect(firstConcurrent.status).toBe('fulfilled');
        expect(secondConcurrent.status).toBe('rejected');
        if (firstConcurrent.status === 'fulfilled') {
            expect(firstConcurrent.value).toBeGreaterThan(roomIds[3]!);
        }
        if (secondConcurrent.status === 'rejected') {
            expect(String(secondConcurrent.reason)).toMatch(
                /Concurrent owned room cap reached \(max 4\)/
            );
        }

        await live.disconnect();
    });
});
