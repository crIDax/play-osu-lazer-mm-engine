import { describe, expect, it, vi } from 'vitest';

import { createOsuApi, createOsuMultiplayerReader } from '../index';

const TIME = '2026-12-08T08:30:00+00:00';
const API = 'https://osu.ppy.sh/api/v2';
const SCORES = `${API}/rooms/11/playlist/22/scores`;
const room = {
    id: 11,
    name: 'Qualifiers',
    starts_at: TIME,
    ends_at: null,
    max_attempts: null,
    playlist: [
        {
            id: 22,
            room_id: 11,
            beatmap_id: 33,
            ruleset_id: 0,
            allowed_mods: [],
            required_mods: [{ acronym: 'DT', settings: { speed_change: 1.2 } }]
        }
    ]
};

const score = (userId: number) => ({
    id: 100 + userId,
    room_id: 11,
    playlist_item_id: 22,
    beatmap_id: 33,
    ruleset_id: 0,
    user_id: userId,
    total_score: 999_999 - userId,
    passed: true,
    ended_at: TIME,
    mods: []
});

const page = (
    scores: ReturnType<typeof score>[],
    { total, cursor }: { total: number; cursor: string | null }
) => Response.json({ scores, total, cursor_string: cursor });

const reader = (...responses: Response[]) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const response of responses) fetch.mockResolvedValueOnce(response);
    const api = createOsuApi({ auth: { token: async () => 'token' }, fetch });
    return { ...createOsuMultiplayerReader({ api }), fetch };
};

describe('osu! multiplayer reader', () => {
    it('reads the room and retains playlist settings', async () => {
        const { getRoom, fetch } = reader(
            Response.json({ ...room, participant_count: 25 })
        );

        await expect(getRoom(11)).resolves.toEqual(room);
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
            `${API}/rooms/11`,
            expect.objectContaining({
                method: 'GET',
                headers: expect.objectContaining({
                    Authorization: 'Bearer token'
                })
            })
        );
    });

    it('fetches the entire leaderboard with the opaque encoded cursor', async () => {
        const cursor = 'abc+/=&';
        const { getPlaylistScores, fetch } = reader(
            page([score(1)], { total: 2, cursor }),
            page([score(2)], { total: 2, cursor: null })
        );

        await expect(getPlaylistScores(11, 22)).resolves.toEqual([
            score(1),
            score(2)
        ]);
        expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
            SCORES,
            `${SCORES}?cursor_string=abc%2B%2F%3D%26`
        ]);
    });

    it('accepts an empty leaderboard', async () => {
        const { getPlaylistScores, fetch } = reader(
            page([], { total: 0, cursor: null })
        );

        await expect(getPlaylistScores(11, 22)).resolves.toEqual([]);
        expect(fetch).toHaveBeenCalledOnce();
    });

    it('rejects a repeated cursor instead of fetching indefinitely', async () => {
        const { getPlaylistScores, fetch } = reader(
            page([score(1)], { total: 3, cursor: 'repeated' }),
            page([score(2)], { total: 3, cursor: 'repeated' })
        );

        await expect(getPlaylistScores(11, 22)).rejects.toThrow(
            'API вернул повторный курсор.'
        );
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('rejects a leaderboard truncated before its reported total', async () => {
        const { getPlaylistScores } = reader(
            page([score(1)], { total: 2, cursor: null })
        );

        await expect(getPlaylistScores(11, 22)).rejects.toThrow(
            'API вернул неполный список результатов.'
        );
    });

    it('rejects changed totals and duplicate player results across pages', async () => {
        const changed = reader(
            page([score(1)], { total: 2, cursor: 'next' }),
            page([score(2)], { total: 3, cursor: null })
        );
        const duplicate = reader(
            page([score(1)], { total: 2, cursor: 'next' }),
            page([score(1)], { total: 2, cursor: null })
        );

        await expect(changed.getPlaylistScores(11, 22)).rejects.toThrow(
            'Список результатов изменился.'
        );
        await expect(duplicate.getPlaylistScores(11, 22)).rejects.toThrow(
            'API вернул повторяющийся результат игрока.'
        );
    });

    it('rejects a second-page HTTP failure without returning prior scores', async () => {
        const { getPlaylistScores } = reader(
            page([score(1)], { total: 2, cursor: 'private-opaque-cursor' }),
            new Response('upstream details', { status: 429 })
        );

        await expect(getPlaylistScores(11, 22)).rejects.toMatchObject({
            statusCode: 429,
            message: 'osu! API HTTP 429 (/rooms/11/playlist/22/scores)'
        });
    });

    it('validates both response shapes', async () => {
        const { getRoom, getPlaylistScores } = reader(
            Response.json({ id: 11, playlist: [] }),
            Response.json({ scores: [score(1)], total: 1, cursor_string: 42 }),
            Response.json({
                scores: [{ ...score(1), total_score: '1200' }],
                total: 1,
                cursor_string: null
            })
        );

        await expect(getRoom(11)).rejects.toMatchObject({ name: 'ZodError' });
        await expect(getPlaylistScores(11, 22)).rejects.toMatchObject({
            name: 'ZodError'
        });
        await expect(getPlaylistScores(11, 22)).rejects.toMatchObject({
            name: 'ZodError'
        });
    });

    it('rejects a mismatched room or playlist in a parsed response', async () => {
        const { getRoom, getPlaylistScores } = reader(
            Response.json({ ...room, id: 12 }),
            page([{ ...score(1), playlist_item_id: 23 }], {
                total: 1,
                cursor: null
            })
        );

        await expect(getRoom(11)).rejects.toThrow('API вернул другую комнату.');
        await expect(getPlaylistScores(11, 22)).rejects.toThrow(
            'API вернул результат другой комнаты или карты.'
        );
    });
});
