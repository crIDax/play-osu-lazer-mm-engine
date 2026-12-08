import { z } from 'zod';

import { modSchema } from '@lazer-mm/domain';

const identifier = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const safeIdentifierSchema = identifier;
const statistics = z.record(z.string(), count);
const HISTORY_PAGE_SIZE = 100;

export const refereeSchema = z.object({
    id: identifier,
    username: z.string().min(1)
});

export const restRoomSchema = z
    .object({
        id: identifier,
        name: z.string().optional(),
        user_id: identifier.optional(),
        status: z.string().optional(),
        channel_id: identifier.nullish(),
        ends_at: z.iso.datetime({ offset: true }).nullish()
    })
    .transform((room) => ({
        id: room.id,
        name: room.name,
        userId: room.user_id,
        status: room.status,
        channelId: room.channel_id,
        endsAt: room.ends_at
    }));

const historyEventSchema = z
    .object({
        id: identifier,
        // Keep unknown event types: only the feature knows which games are accounted for.
        event_type: z.string().min(1),
        playlist_item_id: identifier.nullish(),
        user_id: identifier.nullish(),
        created_at: z.iso.datetime({ offset: true }).optional()
    })
    .transform((event) => ({
        id: event.id,
        eventType: event.event_type,
        playlistItemId: event.playlist_item_id,
        userId: event.user_id,
        createdAt: event.created_at
    }));

export const historyPageSchema = z
    .object({
        room: restRoomSchema,
        events: z.array(historyEventSchema).max(HISTORY_PAGE_SIZE),
        first_event_id: count.optional(),
        last_event_id: count,
        current_playlist_item_id: identifier.nullish()
    })
    .transform((page) => ({
        room: page.room,
        events: page.events,
        firstEventId: page.first_event_id,
        lastEventId: page.last_event_id,
        currentId: page.current_playlist_item_id
    }));

export type RoomHistory = z.infer<typeof historyPageSchema>;

export const scoreIdentitySchema = z.object({ user_id: identifier });
export const scoresAnswerSchema = z.object({ scores: z.array(z.unknown()) });

export const scoreWireSchema = z.object({
    user_id: identifier,
    total_score: count,
    passed: z.boolean(),
    beatmap_id: identifier,
    ruleset_id: count,
    mods: z.array(modSchema),
    room_id: identifier.optional(),
    playlist_item_id: identifier.optional(),
    id: identifier.nullish(),
    build_id: count.nullish(),
    accuracy: z.number().min(0).max(1).nullish(),
    max_combo: count.nullish(),
    statistics: statistics.nullish(),
    maximum_statistics: statistics.nullish(),
    ended_at: z.iso.datetime({ offset: true }).nullish()
});

export const lazerScoreSchema = scoreWireSchema.transform((score) => ({
    userId: score.user_id,
    totalScore: score.total_score,
    passed: score.passed,
    beatmapId: score.beatmap_id,
    rulesetId: score.ruleset_id,
    mods: score.mods,
    scoreId: score.id,
    buildId: score.build_id,
    accuracy: score.accuracy,
    maxCombo: score.max_combo,
    statistics: score.statistics,
    maximumStatistics: score.maximum_statistics,
    endedAt: score.ended_at
}));

export type LazerScore = z.infer<typeof lazerScoreSchema>;

export const roomPersonSchema = z
    .object({
        user_id: identifier,
        username: z.string().optional(),
        status: z.string().optional(),
        slot_id: count.optional(),
        team: z.string().nullish(),
        mods: z.array(modSchema).optional()
    })
    .passthrough();
export const roomPlaylistItemSchema = z
    .object({
        id: identifier,
        order: count.optional(),
        beatmap_id: identifier.optional(),
        ruleset_id: count.optional(),
        required_mods: z.array(modSchema).optional(),
        allowed_mods: z.array(modSchema).optional(),
        freestyle: z.boolean().optional(),
        was_played: z.boolean().optional()
    })
    .passthrough();
export const roomStateNameSchema = z.enum([
    'Unknown',
    'Open',
    'WaitingForLoad',
    'Playing',
    'Closed'
]);

// The referee hub sends players and match settings, but no lifecycle name.
// Lifecycle is tracked locally from events and verified REST evidence.
export const refereeRoomSnapshotSchema = z
    .object({
        room_id: identifier,
        state: z.object({
            type: z.string().min(1),
            locked: z.boolean(),
            slots: z.array(identifier.nullable()).nullable()
        }),
        players: z.array(roomPersonSchema),
        referees: z.array(roomPersonSchema),
        playlist: z.array(roomPlaylistItemSchema)
    })
    .passthrough();

export const roomSnapshotSchema = z
    .object({
        room_id: identifier,
        name: z.string().optional(),
        state: z
            .object({
                name: roomStateNameSchema,
                locked: z.boolean().optional(),
                type: z.string().optional(),
                slots: z.array(identifier.nullable()).optional()
            })
            .passthrough(),
        type: z.string().optional(),
        referees: z.array(roomPersonSchema),
        users: z.array(roomPersonSchema),
        playlist: z.array(roomPlaylistItemSchema),
        playlist_item_id: identifier.nullish(),
        channel_id: identifier.nullish(),
        chat_channel_id: identifier.nullish()
    })
    .passthrough();

export type RoomSnapshot = z.infer<typeof roomSnapshotSchema>;

export const hubEventNames = [
    'UserJoined',
    'UserLeft',
    'UserKicked',
    'UserBanned',
    'RefereeAdded',
    'RefereeRemoved',
    'RoomSettingsChanged',
    'MatchStateChanged',
    'PlaylistItemAdded',
    'PlaylistItemChanged',
    'PlaylistItemRemoved',
    'UserStatusChanged',
    'UserModsChanged',
    'MatchStarted',
    'MatchAborted',
    'MatchCompleted'
] as const;

export const hubRoomEventSchema = z
    .object({ room_id: identifier })
    .passthrough();
export const listRoomsAnswerSchema = z.object({
    room_ids: z.array(identifier)
});
export const chatMessageSchema = z.object({
    message_id: identifier,
    channel_id: identifier,
    sender_id: identifier,
    content: z.string(),
    is_action: z.boolean().optional()
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;
export const chatChannelAnswerSchema = z.object({
    channel: z.object({
        channel_id: identifier,
        type: z.string().min(1),
        users: z.array(identifier).optional()
    })
});
export const reconnectedEventSchema = z.object({
    type: z.literal('reconnected'),
    generation: count
});

export const transportEventSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('start-ready-lost'),
        matchId: z.string().min(1),
        roomId: identifier,
        playlistId: identifier,
        generation: count,
        culpritOsuId: identifier,
        afterStart: z.boolean().optional()
    }),
    z.object({
        type: z.literal('hub'),
        name: z.enum(hubEventNames),
        payload: hubRoomEventSchema,
        generation: count.optional()
    }),
    z.object({
        type: z.literal('chat'),
        message: chatMessageSchema,
        roomId: identifier.optional()
    }),
    z.object({ type: z.literal('chat-offline'), message: z.string() }),
    reconnectedEventSchema
]);
export type TransportEvent = z.infer<typeof transportEventSchema>;

export const roomEvidenceSchema = z
    .object({
        generation: count,
        revision: count,
        inventory: z.array(identifier).readonly(),
        observedAt: z.number().int().nonnegative(),
        id: identifier,
        name: z.string().optional(),
        state: z
            .object({
                name: roomStateNameSchema,
                locked: z.boolean().optional(),
                type: z.string().optional(),
                slots: z.array(identifier.nullable()).optional()
            })
            .passthrough()
            .readonly(),
        users: z
            .array(
                z
                    .object({
                        userId: identifier,
                        username: z.string().optional(),
                        role: z.enum(['referee', 'player', 'spectator']),
                        status: z.string().optional(),
                        slotId: count.optional(),
                        team: z.string().nullish(),
                        mods: z
                            .array(modSchema.readonly())
                            .readonly()
                            .optional()
                    })
                    .readonly()
            )
            .readonly(),
        playlist: z.array(roomPlaylistItemSchema.readonly()).readonly(),
        currentPlaylistItemId: identifier.nullish(),
        channelId: identifier.nullish(),
        gameplay: z
            .object({
                matchId: z.string().min(1),
                playlistId: identifier,
                generation: count,
                playedUserIds: z.array(identifier).readonly(),
                finishedUserIds: z.array(identifier).readonly()
            })
            .readonly()
            .optional()
    })
    .readonly();

export type RoomEvidence = Readonly<z.infer<typeof roomEvidenceSchema>>;
