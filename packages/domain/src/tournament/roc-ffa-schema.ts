import { z } from 'zod';

import type { RocFfaState } from './roc-ffa';

const FFA_PLAYER_COUNT = 4;
const MIN_PICK_MAPS = 8;

const osuIdSchema = z.int().positive();
const mapCodeSchema = z
    .string()
    .min(1)
    .refine((code) => code.trim() === code);

const rocFfaScoreSchema = z.strictObject({
    osuId: osuIdSchema,
    score: z.int().nonnegative().nullable()
});

const rocFfaMapResultSchema = z.strictObject({
    mapCode: mapCodeSchema,
    scores: z.array(rocFfaScoreSchema).min(2).max(FFA_PLAYER_COUNT)
});

const rocFfaStandingSchema = z.strictObject({
    osuIds: z.array(osuIdSchema).min(1).max(FFA_PLAYER_COUNT),
    points: z.number().nonnegative()
});

const rocFfaStepSchema = z.discriminatedUnion('phase', [
    z.strictObject({
        phase: z.literal('pick'),
        osuId: osuIdSchema
    }),
    z.strictObject({
        phase: z.literal('playing'),
        mapCode: mapCodeSchema
    }),
    z.strictObject({
        phase: z.literal('tiebreaker'),
        mapCode: mapCodeSchema,
        osuIds: z.array(osuIdSchema).min(2).max(FFA_PLAYER_COUNT),
        freeMod: z.literal(true)
    }),
    z.strictObject({
        phase: z.literal('tiebreakerReview'),
        osuIds: z.array(osuIdSchema).min(2).max(FFA_PLAYER_COUNT)
    }),
    z.strictObject({
        phase: z.literal('finished'),
        qualified: z.array(osuIdSchema).length(2),
        eliminated: z.array(osuIdSchema).length(2)
    })
]);

export const ROC_FFA_LOBBY_STATUSES = [
    'scheduled',
    'live',
    'finished'
] as const;
export type RocFfaLobbyStatus = (typeof ROC_FFA_LOBBY_STATUSES)[number];
export const rocFfaLobbyStatusSchema = z.enum(ROC_FFA_LOBBY_STATUSES);

export const ROC_FFA_AUTO_REFEREE_PHASES = [
    'creating',
    'pick',
    'applying',
    'ready',
    'starting',
    'playing',
    'attention',
    'closing'
] as const;
export type RocFfaAutoRefereePhase =
    (typeof ROC_FFA_AUTO_REFEREE_PHASES)[number];

export const ROC_FFA_READY_TIMEOUT_POLICIES = ['pause_for_referee'] as const;
export type RocFfaReadyTimeoutPolicy =
    (typeof ROC_FFA_READY_TIMEOUT_POLICIES)[number];

const rocFfaRecordedAttemptSchema = z.strictObject({
    playlistId: z.int().positive(),
    mapCode: mapCodeSchema
});

export const rocFfaAutoRefereeStateSchema = z.strictObject({
    phase: z.enum(ROC_FFA_AUTO_REFEREE_PHASES),
    roomName: z.string().min(1),
    setupCompleted: z.boolean().optional(),
    playlistId: z.int().positive().nullable(),
    appliedMapCode: mapCodeSchema.nullable(),
    recordedAttempts: z.array(rocFfaRecordedAttemptSchema).optional(),
    voidedPlaylistIds: z.array(z.int().positive()),
    invitedOsuIds: z.array(osuIdSchema),
    readyTimeoutPolicy: z.enum(ROC_FFA_READY_TIMEOUT_POLICIES),
    pausedReason: z.string().nullable(),
    pausedByOsuId: osuIdSchema.nullable(),
    resumePhase: z.enum(ROC_FFA_AUTO_REFEREE_PHASES).nullable().optional(),
    resultPendingSinceMs: z.int().nonnegative().nullable().optional(),
    resultLastCheckedMs: z.int().nonnegative().nullable().optional(),
    lastChatMessageId: z.int().nonnegative(),
    lastAnnouncedKey: z.string().nullable()
});
export type RocFfaAutoRefereeState = z.infer<
    typeof rocFfaAutoRefereeStateSchema
>;

export const rocFfaStateSchema: z.ZodType<RocFfaState> = z.strictObject({
    players: z.tuple([osuIdSchema, osuIdSchema, osuIdSchema, osuIdSchema]),
    mapCodes: z.array(mapCodeSchema).min(MIN_PICK_MAPS),
    tiebreakerCode: mapCodeSchema,
    step: rocFfaStepSchema,
    results: z.array(rocFfaMapResultSchema),
    standings: z.array(rocFfaStandingSchema),
    tiebreakerResult: rocFfaMapResultSchema.nullable()
});
