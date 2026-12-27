import { z } from 'zod';

import { ensure, modSchema } from '@lazer-mm/domain';

import type { OsuApi } from './api';

const identifier = z.number().int().positive();
const count = z.number().int().nonnegative();
const timestamp = z.iso.datetime({ offset: true });

const roomSchema = z.object({
    id: identifier,
    name: z.string(),
    starts_at: timestamp.nullable(),
    ends_at: timestamp.nullable(),
    max_attempts: count.nullable(),
    playlist: z.array(
        z.object({
            id: identifier,
            room_id: identifier,
            beatmap_id: identifier,
            ruleset_id: count,
            required_mods: z.array(modSchema),
            allowed_mods: z.array(modSchema)
        })
    )
});

const scoreSchema = z.object({
    id: identifier,
    room_id: identifier,
    playlist_item_id: identifier,
    beatmap_id: identifier,
    user_id: identifier,
    ruleset_id: count,
    total_score: count,
    passed: z.boolean(),
    ended_at: timestamp,
    mods: z.array(modSchema)
});

const pageSchema = z.object({
    scores: z.array(scoreSchema),
    total: count,
    cursor_string: z.string().min(1).nullable()
});

export type OsuMultiplayerRoom = z.infer<typeof roomSchema>;
export type OsuPlaylistScore = z.infer<typeof scoreSchema>;

const DEFAULT_PAGE_DELAY_MS = 1050;

const defaultSleep = (ms: number) =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });

export const createOsuMultiplayerReader = ({
    api,
    pageDelayMs = process.env.NODE_ENV === 'test' ? 0 : DEFAULT_PAGE_DELAY_MS,
    sleep = defaultSleep
}: {
    api: OsuApi;
    pageDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
}) => ({
    getRoom: async (roomId: number): Promise<OsuMultiplayerRoom> => {
        const room = roomSchema.parse(
            await api.request(`/rooms/${identifier.parse(roomId)}`)
        );
        ensure(
            room.id === roomId &&
                room.playlist.every((item) => item.room_id === roomId),
            'API вернул другую комнату.'
        );
        return room;
    },

    // osu! returns personal bests for this item, so this cannot recover earlier attempts.
    getPlaylistScores: async (
        roomId: number,
        playlistItemId: number
    ): Promise<OsuPlaylistScore[]> => {
        const route = `/rooms/${identifier.parse(roomId)}/playlist/${identifier.parse(playlistItemId)}/scores`;
        const scores: OsuPlaylistScore[] = [];
        const users = new Set<number>();
        const seenCursors = new Set<string>();
        let cursor: string | null = null;
        let total: number | undefined;

        do {
            if (cursor !== null && pageDelayMs > 0) await sleep(pageDelayMs);
            const path =
                cursor === null
                    ? route
                    : `${route}?${new URLSearchParams({ cursor_string: cursor })}`;
            const page = pageSchema.parse(await api.request(path));
            total ??= page.total;
            ensure(total === page.total, 'Список результатов изменился.');
            for (const score of page.scores) {
                ensure(
                    score.room_id === roomId &&
                        score.playlist_item_id === playlistItemId,
                    'API вернул результат другой комнаты или карты.'
                );
                ensure(
                    !users.has(score.user_id),
                    'API вернул повторяющийся результат игрока.'
                );
                users.add(score.user_id);
                scores.push(score);
            }

            cursor = page.cursor_string;
            if (cursor !== null) {
                ensure(
                    !seenCursors.has(cursor),
                    'API вернул повторный курсор.'
                );
                seenCursors.add(cursor);
                ensure(
                    page.scores.length > 0 && scores.length < total,
                    'API вернул неполный список результатов.'
                );
            }
        } while (cursor !== null);
        ensure(
            scores.length === total,
            'API вернул неполный список результатов.'
        );
        return scores;
    }
});
