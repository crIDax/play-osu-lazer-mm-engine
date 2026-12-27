import { describe, expect, it } from 'vitest';

import { pilotPool } from '@lazer-mm/domain/testing';

import { createFakeLazer } from '../fake-lazer';
import type { TransportMatch } from '../transport';

const match: TransportMatch = {
    id: 'match-id',
    mode: 'osu',
    players: [
        { osuId: 1, name: 'P1' },
        { osuId: 2, name: 'P2' }
    ],
    pool: pilotPool(),
    roomId: null,
    current: 'NM1',
    playlistId: null,
    roomName: 'PLAYLO: (P1) vs (P2)',
    score: [0, 0],
    bans: [],
    picks: [],
    attempts: []
};

describe('FakeLazer', () => {
    it('creates idle players, distinct playlists, and closes rooms', async () => {
        const lazer = createFakeLazer();
        expect(lazer.connected).toBe(true);
        expect(lazer.chatConnected).toBe(true);
        expect(lazer.refereeOsuId).toBe(999_999);

        const roomId = await lazer.create(match);
        expect(roomId).toBe(1001);
        expect(await lazer.listRooms()).toEqual([1001]);
        expect(lazer.users(roomId)).toEqual([
            { userId: 1, status: 'idle' },
            { userId: 2, status: 'idle' }
        ]);
        await lazer.setup({ ...match, roomId });
        const first = await lazer.apply({ ...match, roomId });
        expect(first).toBe(1002);
        await lazer.start({ ...match, roomId, playlistId: first });
        const replay = await lazer.apply({ ...match, roomId });
        expect(replay).toBeGreaterThan(first);
        await lazer.close(roomId);
        expect(await lazer.listRooms()).toEqual([]);
    });

    it('refuses operations on missing rooms', async () => {
        const lazer = createFakeLazer();
        await expect(lazer.setup({ ...match, roomId: 1001 })).rejects.toThrow(
            /does not exist/
        );
        await expect(
            lazer.start({ ...match, roomId: 1001, playlistId: 1 })
        ).rejects.toThrow(/does not exist/);
        await expect(lazer.close(1001)).rejects.toThrow(/does not exist/);
    });

    it('enforces the concurrent owned room cap (default 4)', async () => {
        const lazer = createFakeLazer();
        const created: number[] = [];
        for (let index = 0; index < 4; index += 1) {
            created.push(await lazer.create(match));
        }
        await expect(lazer.create(match)).rejects.toThrow(
            /Concurrent owned room cap reached \(max 4\)/
        );
        await lazer.close(created[0]!);
        const fifth = await lazer.create(match);
        expect(fifth).toBeGreaterThan(created[3]!);
    });
});
