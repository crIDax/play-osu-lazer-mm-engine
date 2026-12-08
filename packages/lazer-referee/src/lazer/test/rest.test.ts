import { describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

import {
    DomainError,
    MODES,
    type Mode,
    RULESET_BY_MODE
} from '@lazer-mm/domain';
import { offlinePool } from '@lazer-mm/domain/testing';

import { createLazerRest } from '../rest';
import type { TransportMatch } from '../transport';

const fixture = (mode: Mode = 'osu') => {
    const pool = offlinePool(mode);
    const map = pool.maps[0]!;
    map.requiredMods = [{ acronym: 'DT', settings: { speed_change: 1.2 } }];
    map.allowedMods = [{ acronym: 'HD' }];
    const match: TransportMatch = {
        id: 'match',
        mode,
        pool,
        players: [
            { osuId: 1, name: 'One' },
            { osuId: 2, name: 'Two' }
        ],
        roomId: 77,
        current: map.code,
        playlistId: 101,
        roomName: 'PLAYLO: (One) vs (Two)',
        score: [0, 0],
        bans: [],
        picks: [],
        attempts: []
    };
    const score = {
        user_id: 1,
        total_score: 0,
        passed: false,
        ruleset_id: RULESET_BY_MODE[mode],
        beatmap_id: map.beatmapId,
        room_id: 77,
        playlist_item_id: 101,
        mods: map.requiredMods,
        id: 123,
        build_id: 456,
        accuracy: 0.5,
        max_combo: 12,
        statistics: { great: 12, miss: 2 },
        maximum_statistics: { great: 14 },
        ended_at: '2026-09-30T00:00:00Z'
    };
    const request = vi.fn<
        (
            route: string,
            options?: {
                method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
                body?: unknown;
            }
        ) => Promise<unknown>
    >();
    const rest = createLazerRest({ api: { request } });
    return { rest, request, match, score, map };
};

const page = (ids: number[], lastEventId: number) => ({
    room: { id: 77 },
    events: ids.map((id) => ({
        id,
        event_type: 'game_completed',
        playlist_item_id: 101
    })),
    last_event_id: lastEventId,
    current_playlist_item_id: 101
});

describe('REST identities and chat', () => {
    it('validates /me and room identity and normalizes channel id', async () => {
        const { rest, request } = fixture();
        request
            .mockResolvedValueOnce({ id: 9, username: 'Ref' })
            .mockResolvedValueOnce({ id: 77, channel_id: 12 });
        await expect(rest.me()).resolves.toEqual({ id: 9, username: 'Ref' });
        await expect(rest.room(77)).resolves.toMatchObject({
            id: 77,
            channelId: 12
        });
        expect(request.mock.calls.map(([route]) => route)).toEqual([
            '/me',
            '/rooms/77'
        ]);
    });
    it.each([
        {},
        { id: 0, username: 'Ref' },
        { id: '9', username: 'Ref' },
        { id: Number.MAX_SAFE_INTEGER + 1, username: 'Ref' }
    ])('rejects malformed referee identity %j', async (answer) => {
        const { rest, request } = fixture();
        request.mockResolvedValue(answer);
        await expect(rest.me()).rejects.toThrow();
    });
    it('rejects an answer for another room', async () => {
        const { rest, request } = fixture();
        request.mockResolvedValue({ id: 78 });
        await expect(rest.room(77)).rejects.toThrow();
    });
    it('validates channel identity and PM participant IDs from GET', async () => {
        const { rest, request } = fixture();
        request.mockResolvedValueOnce({
            channel: {
                channel_id: 88,
                type: 'PM',
                users: [7, 12]
            }
        });
        await expect(rest.channel(88)).resolves.toEqual({
            id: 88,
            type: 'PM',
            users: [7, 12]
        });
        expect(request).toHaveBeenCalledWith('/chat/channels/88');
        request.mockResolvedValueOnce({
            channel: {
                channel_id: 89,
                type: 'PM',
                users: [7, 12]
            }
        });
        await expect(rest.channel(88)).rejects.toThrow(
            'API вернул другой канал чата.'
        );
        request.mockResolvedValueOnce({
            channel: {
                channel_id: 88,
                type: 'PM',
                users: [7, '12']
            }
        });
        await expect(rest.channel(88)).rejects.toThrow();
    });
    it('uses the established room and private chat routes', async () => {
        const { rest, request } = fixture();
        request.mockResolvedValue({});
        await rest.sendMessage({ channelId: 12, message: 'Ready' });
        await rest.sendPrivateMessage({ osuId: 1, message: 'Join' });
        expect(request.mock.calls).toEqual([
            [
                '/chat/channels/12/messages',
                { method: 'POST', body: { message: 'Ready', is_action: false } }
            ],
            [
                '/chat/new',
                {
                    method: 'POST',
                    body: { target_id: 1, message: 'Join', is_action: false }
                }
            ]
        ]);
    });
});

describe('REST history', () => {
    it('preserves every event id and unknown game evidence for the feature consumer', async () => {
        const { rest, request } = fixture();
        request.mockResolvedValueOnce(page([3, 8], 10)).mockResolvedValueOnce({
            ...page([10], 10),
            events: [
                {
                    id: 10,
                    event_type: 'unknown_game_event',
                    playlist_item_id: 999
                }
            ]
        });
        const history = await rest.history(77);
        expect(history.events.map((event) => event.id)).toEqual([3, 8, 10]);
        expect(history.events[2]).toMatchObject({
            eventType: 'unknown_game_event',
            playlistItemId: 999
        });
        expect(history).toMatchObject({ lastEventId: 10, currentId: 101 });
        expect(request.mock.calls.map(([route]) => route)).toEqual([
            '/rooms/77/events?after=0&limit=100',
            '/rooms/77/events?after=8&limit=100'
        ]);
    });
    it.each([
        ['empty', page([], 0)],
        ['incomplete', page([], 10)],
        ['wrong room', { ...page([1], 1), room: { id: 78 } }],
        ['duplicates', page([1, 1], 1)],
        ['unsorted', page([2, 1], 2)],
        ['overshoot', page([2], 1)],
        [
            'oversized',
            page(
                Array.from({ length: 101 }, (_, index) => index + 1),
                101
            )
        ],
        [
            'unsafe id',
            page([Number.MAX_SAFE_INTEGER + 1], Number.MAX_SAFE_INTEGER + 1)
        ]
    ])('rejects %s history', async (_name, answer) => {
        const { rest, request } = fixture();
        request.mockResolvedValue(answer);
        await expect(rest.history(77)).rejects.toThrow();
    });
    it('rejects a looping cursor', async () => {
        const { rest, request } = fixture();
        request.mockResolvedValue(page([1], 2));
        await expect(rest.history(77)).rejects.toThrow();
        expect(request).toHaveBeenCalledTimes(2);
    });
    it.each([true, false])(
        'bounds history at 20 pages (complete=%s)',
        async (complete) => {
            const { rest, request } = fixture();
            for (let id = 1; id <= 20; id++)
                request.mockResolvedValueOnce(page([id], complete ? 20 : 21));
            if (complete) {
                const history = await rest.history(77);
                expect(history.events).toHaveLength(20);
            } else await expect(rest.history(77)).rejects.toThrow();
            expect(request).toHaveBeenCalledTimes(20);
        }
    );
});

describe.each(MODES)('REST %s scores', (mode) => {
    it('accepts a failed zero play and keeps real statistics', async () => {
        const { rest, request, match, score } = fixture(mode);
        request.mockResolvedValue({ scores: [score] });
        await expect(rest.results({ match, playlistId: 101 })).resolves.toEqual(
            [
                {
                    userId: 1,
                    totalScore: 0,
                    passed: false,
                    rulesetId: RULESET_BY_MODE[mode],
                    beatmapId: score.beatmap_id,
                    mods: score.mods,
                    scoreId: 123,
                    buildId: 456,
                    accuracy: 0.5,
                    maxCombo: 12,
                    statistics: { great: 12, miss: 2 },
                    maximumStatistics: { great: 14 },
                    endedAt: '2026-09-30T00:00:00Z'
                }
            ]
        );
        expect(request).toHaveBeenCalledWith(
            '/rooms/77/playlist/101/scores?limit=100'
        );
    });
    it.each([
        ['wrong map', { beatmap_id: 99 }],
        ['missing map', { beatmap_id: undefined }],
        ['wrong ruleset', { ruleset_id: 9 }],
        ['required mod absent', { mods: [] }],
        ['unexpected mod', { mods: [{ acronym: 'HR' }] }],
        [
            'wrong settings',
            { mods: [{ acronym: 'DT', settings: { speed_change: 1.3 } }] }
        ],
        [
            'duplicate mods',
            {
                mods: [
                    { acronym: 'DT', settings: { speed_change: 1.2 } },
                    { acronym: 'DT', settings: { speed_change: 1.2 } }
                ]
            }
        ],
        ['negative', { total_score: -1 }],
        ['unsafe', { total_score: Number.MAX_SAFE_INTEGER + 1 }],
        ['fractional', { total_score: 1.1 }],
        ['NaN', { total_score: Number.NaN }],
        ['wrong room', { room_id: 78 }],
        ['wrong playlist', { playlist_item_id: 102 }]
    ])('rejects %s evidence', async (_name, changes) => {
        const { rest, request, match, score } = fixture(mode);
        request.mockResolvedValue({ scores: [{ ...score, ...changes }] });
        await expect(
            rest.results({ match, playlistId: 101 })
        ).rejects.toThrow();
    });
    it('rejects duplicate participants and preserves missing participants', async () => {
        const { rest, request, match, score } = fixture(mode);
        request
            .mockResolvedValueOnce({ scores: [score, score] })
            .mockResolvedValueOnce({ scores: [score] })
            .mockResolvedValueOnce({ scores: [] });
        await expect(
            rest.results({ match, playlistId: 101 })
        ).rejects.toThrow();
        expect(await rest.results({ match, playlistId: 101 })).toHaveLength(1);
        await expect(rest.results({ match, playlistId: 101 })).resolves.toEqual(
            []
        );
    });
});

describe('REST mod settings policy', () => {
    it.each(['mod-settings', 'malformed'])(
        'rejects parsed %s evidence with a fixed diagnostic and no raw cause',
        async (kind) => {
            const { rest, request, match, score } = fixture();
            const unsafe = 'PRIVATE_RESULT_TOKEN_AND_RAW_API_BODY';
            request.mockResolvedValue(
                kind === 'malformed'
                    ? { scores: unsafe }
                    : {
                          scores: [
                              {
                                  ...score,
                                  private_payload: unsafe,
                                  mods: [
                                      {
                                          acronym: 'DT',
                                          settings: { speed_change: 1.3 }
                                      }
                                  ]
                              },
                              { ...score, user_id: 2 }
                          ]
                      }
            );
            const error: unknown = await rest
                .results({ match, playlistId: 101 })
                .catch((error_: unknown) => error_);
            expect(error).toBeInstanceOf(Error);
            expect(error).toMatchObject({
                name: 'LazerResultValidationError',
                code: 'LAZER_RESULT_VALIDATION_REJECTED',
                message:
                    'Map results were received but rejected by score validation.'
            });
            expect(error).not.toHaveProperty('cause');
            expect(JSON.stringify(error)).not.toContain(unsafe);
        }
    );

    it.each([
        new Error('PRIVATE_RESULT_TOKEN_AND_RAW_API_BODY'),
        new DomainError('PRIVATE_RESULT_TOKEN_AND_RAW_API_BODY'),
        new ZodError([])
    ])(
        'preserves request failures outside score validation (%s)',
        async (error) => {
            const { rest, request, match } = fixture();
            request.mockRejectedValue(error);
            await expect(rest.results({ match, playlistId: 101 })).rejects.toBe(
                error
            );
        }
    );

    it('compares only explicit allowed-mod settings but every required setting', async () => {
        const { rest, request, match, score, map } = fixture();
        map.requiredMods = [];
        map.allowedMods = [{ acronym: 'DT' }];
        request.mockResolvedValue({
            scores: [
                {
                    ...score,
                    mods: [{ acronym: 'DT', settings: { speed_change: 1.3 } }]
                }
            ]
        });
        expect(await rest.results({ match, playlistId: 101 })).toHaveLength(1);
        map.allowedMods = [{ acronym: 'DT', settings: { speed_change: 1.2 } }];
        await expect(
            rest.results({ match, playlistId: 101 })
        ).rejects.toThrow();
    });
    it.each(['Horizontal', 'Vertical', 'Both'])(
        'accepts a %s Mirror score when optional reflection is unconstrained',
        async (reflection) => {
            const { rest, request, match, score, map } = fixture();
            map.requiredMods = [];
            map.allowedMods = [{ acronym: 'MR' }];
            request.mockResolvedValue({
                scores: [
                    {
                        ...score,
                        mods: [{ acronym: 'MR', settings: { reflection } }]
                    }
                ]
            });
            expect(await rest.results({ match, playlistId: 101 })).toHaveLength(
                1
            );
        }
    );
    it('accepts generated random seeds through the existing domain comparator', async () => {
        const { rest, request, match, score, map } = fixture('mania_4k');
        map.requiredMods = [{ acronym: 'RD' }];
        request.mockResolvedValue({
            scores: [
                { ...score, mods: [{ acronym: 'RD', settings: { seed: 123 } }] }
            ]
        });
        expect(await rest.results({ match, playlistId: 101 })).toHaveLength(1);
    });
});
