import { z } from 'zod';

import { RULESET_BY_MODE, ensure } from '@lazer-mm/domain';

import type { Clock } from '../clock';
import {
    type DiagnosticFailure,
    type DiagnosticSink,
    type RuntimeDiagnostic,
    diagnosticError,
    emitDiagnostic
} from '../diagnostics';
import type { OsuAuth } from '../osu';
import { type SocketFactory, createChatSession } from './chat-session';
import { type HubFactory, createHubSession } from './hub-session';
import {
    type OsuMessageLimiter,
    type OutboundMessageMetrics,
    type OutboundMessageOptions,
    createOsuMessageLimiter
} from './outbound-message-limiter';
import { readPlayerReadiness, readPlayerStatus } from './player-readiness';
import { planPlaylist } from './playlist';
import { currentPlaylistItemId, matchesPlaylistMap } from './playlist-evidence';
import type { LazerRest } from './rest';
import {
    MAX_ROOM_SEATS,
    getRoomSeatCount,
    hasExpectedRoomSeats,
    isGuestSeat,
    minRoomSeats,
    nextSeatAction,
    planSeats,
    spectatorSlotOffset
} from './seats';
import {
    StartInterruptedError,
    StartNotSentError,
    type TransportMatch
} from './transport';
import {
    type LazerScore,
    type RoomEvidence,
    type RoomHistory,
    type TransportEvent,
    hubEventNames,
    hubRoomEventSchema,
    listRoomsAnswerSchema,
    reconnectedEventSchema,
    refereeRoomSnapshotSchema,
    roomEvidenceSchema,
    roomPersonSchema,
    roomPlaylistItemSchema,
    roomSnapshotSchema,
    transportEventSchema
} from './wire';

type SendRoomMessageInput = {
    roomId: number;
    message: string;
} & Pick<OutboundMessageOptions, 'priority' | 'isFresh'>;

type SendDirectMessageInput = {
    osuId: number;
    message: string;
} & Pick<OutboundMessageOptions, 'priority' | 'isFresh'>;

const EVIDENCE_TTL_MS = 10_000;
// Renew ahead of expiry so availability reads do not briefly close the queue.
const INVENTORY_REFRESH_MS = 5000;
const ROOM_OWNER_RETRY_MS = 30_000;
const EVIDENCE_POLL_LIMIT = 30;
const EVIDENCE_POLL_DELAY_MS = 100;
const SEAT_STEP_LIMIT = 16;
const MIN_ROOM_SEATS = 4;
const SPECTATOR_JOIN_GRACE_MS = 10_000;
const MAX_PLAYLIST_ITEMS = 50;
const MAX_ROOM_NAME = 200;
export const DEFAULT_MAX_CONCURRENT_ROOMS = 4;
const inventoryFailureType = (stage: RuntimeDiagnostic['stage']) =>
    ['validate-inventory', 'validate-room'].includes(stage ?? '')
        ? 'invalid-response'
        : 'unknown';
const START_COUNTDOWN_SECONDS = 5;
const START_CONFIRM_POLL_LIMIT =
    (START_COUNTDOWN_SECONDS * 1000) / EVIDENCE_POLL_DELAY_MS +
    EVIDENCE_POLL_LIMIT;
type Room = ReturnType<typeof roomSnapshotSchema.parse>;
type HubEventName = (typeof hubEventNames)[number];
type SpectatorRoom = Pick<
    TransportMatch,
    | 'allowedStreamerOsuIds'
    | 'externalRoomOwnerOsuId'
    | 'roomName'
    | 'streamerSeats'
>;
type SeatedMatch = SpectatorRoom & {
    players: readonly { osuId: number }[];
    activePlayerOsuIds?: readonly number[];
};
type MatchSpectatorRoom = SpectatorRoom & {
    matchId: string;
    roomId: number;
    playerIds: readonly number[];
};
const roomSeatLayout = (
    match: SpectatorRoom & {
        players?: readonly { osuId: number }[];
        playerIds?: readonly number[];
    }
) => ({
    allowedStreamerOsuIds: match.allowedStreamerOsuIds,
    externalRoomOwnerOsuId: match.externalRoomOwnerOsuId,
    streamerSeats: match.streamerSeats,
    playerCount: match.players?.length ?? match.playerIds?.length
});
export type MatchSpectatorSync = MatchSpectatorRoom & {
    allowedStreamerOsuIds: readonly number[];
    beforeDispatch?: () => Promise<void>;
};
type SpectatorInviteTarget = MatchSpectatorRoom & {
    osuId: number;
    beforeDispatch?: () => Promise<void>;
};
type SpectatorAdjustment =
    | { type: 'waiting' | 'unchanged' | 'clear-absent-slots' }
    | { type: 'kick'; osuId: number }
    | { type: 'move'; osuId: number; slot: number };
const matchCountdownEvent = hubRoomEventSchema.extend({
    type: z.literal('match_start'),
    countdown_id: z.int().nonnegative()
});
type EvidenceWait = {
    roomId: number;
    predicate: (evidence: RoomEvidence) => boolean;
    message: string;
    pollLimit?: number;
};
const upcomingPlaylist = (evidence: RoomEvidence) => {
    ensure(
        evidence.playlist.every((item) => typeof item.was_played === 'boolean'),
        'Неизвестно состояние истории плейлиста; нужна сверка комнаты.'
    );
    return evidence.playlist
        .filter((item) => item.was_played === false)
        .toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0));
};

type LiveLazerOptions = {
    auth: Pick<OsuAuth, 'token'> & Partial<Pick<OsuAuth, 'forceRefresh'>>;
    rest: LazerRest;
    clock: Clock;
    signal?: AbortSignal;
    log?: (message: string, error?: DiagnosticFailure) => void;
    diagnostic?: DiagnosticSink;
    hubFactory?: HubFactory;
    socketFactory?: SocketFactory;
    commandPaceMs?: number;
    messageLimiter?: OsuMessageLimiter;
    maxConcurrentRooms?: number;
};

const parseRoom = (
    value: unknown,
    {
        roomId,
        initialState = 'Unknown'
    }: { roomId?: number; initialState?: Room['state']['name'] } = {}
): Room => {
    const response = z.object({ room: z.unknown() }).safeParse(value);
    const payload = response.success ? response.data.room : value;
    const wire = refereeRoomSnapshotSchema.safeParse(payload);
    const room = roomSnapshotSchema.parse(
        wire.success
            ? {
                  ...wire.data,
                  users: wire.data.players,
                  state: {
                      ...wire.data.state,
                      slots: wire.data.state.slots ?? undefined,
                      name: initialState
                  }
              }
            : payload
    );
    ensure(
        roomId === undefined || room.room_id === roomId,
        'API вернул другую комнату.'
    );
    return room;
};

type RoomEventInput = {
    room: Room;
    name: HubEventName;
    payload: Record<string, unknown>;
};

type PendingStart = {
    match: TransportMatch;
    generation: number;
    interrupted: boolean;
    started: boolean;
    acknowledged: boolean;
    culpritOsuId?: number;
};

type StartCancellation = {
    culpritOsuId: number;
    afterStart?: boolean;
    expectedGeneration?: number;
};

const activeStartPlayers = ({
    match,
    cancellation,
    evidence
}: {
    match: TransportMatch;
    cancellation: StartCancellation;
    evidence: RoomEvidence;
}) => {
    const culprit = evidence.users.find(
        ({ userId }) => userId === cancellation.culpritOsuId
    );
    const participantIds =
        match.activePlayerOsuIds ?? match.players.map(({ osuId }) => osuId);
    const others = participantIds
        .filter((osuId) => osuId !== cancellation.culpritOsuId)
        .map((osuId) => evidence.users.find(({ userId }) => userId === osuId));
    const culpritNotPlaying =
        culprit === undefined ||
        culprit.status === 'idle' ||
        (cancellation.afterStart === true && culprit.status === 'ready');
    const one =
        culpritNotPlaying &&
        others.some((other) =>
            cancellation.afterStart === true
                ? other?.status === 'playing'
                : other?.status === 'ready' || other?.status === 'playing'
        );
    return {
        one,
        both:
            !one &&
            (culprit?.status === 'ready' || culprit?.status === 'playing') &&
            others.every(
                (other) =>
                    other?.status === 'ready' || other?.status === 'playing'
            )
    };
};

type GameplayReceipt = {
    matchId: string;
    playlistId: number;
    generation: number;
    players: readonly number[];
    observeOutsiders: boolean;
    started: boolean;
    played: Set<number>;
    finished: Set<number>;
};

const applyUserEvent = ({ room, name, payload }: RoomEventInput): Room => {
    switch (name) {
        case 'UserJoined': {
            if (
                room.referees.some(
                    (referee) => referee.user_id === payload.user_id
                )
            )
                return room;
            // Referee joins send only IDs; new server members start with no mods.
            const user = roomPersonSchema.parse(
                payload.user ?? {
                    user_id: payload.user_id,
                    status: 'idle',
                    mods: []
                }
            );
            return roomSnapshotSchema.parse({
                ...room,
                users: [
                    ...room.users.filter(
                        (candidate) => candidate.user_id !== user.user_id
                    ),
                    user
                ]
            });
        }
        case 'UserLeft':
        case 'UserKicked':
        case 'UserBanned': {
            const slots =
                room.state.locked !== true && room.state.slots
                    ? room.state.slots.map((id) =>
                          id === payload.user_id ? null : id
                      )
                    : room.state.slots;
            return roomSnapshotSchema.parse({
                ...room,
                state: { ...room.state, slots },
                users: room.users.filter(
                    (user) => user.user_id !== payload.user_id
                )
            });
        }
        case 'UserStatusChanged': {
            return roomSnapshotSchema.parse({
                ...room,
                state:
                    payload.status === 'playing'
                        ? { ...room.state, name: 'Playing' }
                        : room.state,
                users: room.users.map((user) =>
                    user.user_id === payload.user_id &&
                    typeof payload.status === 'string'
                        ? { ...user, status: payload.status }
                        : user
                )
            });
        }
        case 'UserModsChanged': {
            return roomSnapshotSchema.parse({
                ...room,
                users: room.users.map((user) =>
                    user.user_id === payload.user_id &&
                    Array.isArray(payload.mods)
                        ? { ...user, mods: payload.mods }
                        : user
                )
            });
        }
        case 'RefereeAdded': {
            const userId = z
                .number()
                .int()
                .positive()
                .max(Number.MAX_SAFE_INTEGER)
                .parse(payload.user_id);
            const referee = roomPersonSchema.parse({ user_id: userId });
            return roomSnapshotSchema.parse({
                ...room,
                referees: [
                    ...room.referees.filter((user) => user.user_id !== userId),
                    referee
                ]
            });
        }
        case 'RefereeRemoved': {
            return roomSnapshotSchema.parse({
                ...room,
                referees: room.referees.filter(
                    (user) => user.user_id !== payload.user_id
                )
            });
        }
        default: {
            return room;
        }
    }
};

const applyPlaylistEvent = ({ room, name, payload }: RoomEventInput): Room => {
    switch (name) {
        case 'PlaylistItemAdded':
        case 'PlaylistItemChanged': {
            const playlistItem = roomPlaylistItemSchema.parse(
                payload.item ?? payload.playlist_item
            );
            return roomSnapshotSchema.parse({
                ...room,
                playlist: [
                    ...room.playlist.filter(
                        (item) => item.id !== playlistItem.id
                    ),
                    playlistItem
                ]
            });
        }
        case 'PlaylistItemRemoved': {
            const removedId = payload.playlist_item_id ?? payload.item_id;
            return roomSnapshotSchema.parse({
                ...room,
                playlist_item_id:
                    room.playlist_item_id === removedId
                        ? undefined
                        : room.playlist_item_id,
                playlist: room.playlist.filter((item) => item.id !== removedId)
            });
        }
        default: {
            return room;
        }
    }
};

const applyRoomEvent = ({ room, name, payload }: RoomEventInput): Room => {
    switch (name) {
        case 'RoomSettingsChanged': {
            return roomSnapshotSchema.parse({ ...room, ...payload });
        }
        case 'MatchStateChanged': {
            const settings = z
                .object({
                    type: z.string().optional(),
                    locked: z.boolean().optional(),
                    slots: z
                        .array(z.number().int().positive().nullable())
                        .nullable()
                        .optional()
                })
                .parse(payload.state);
            return roomSnapshotSchema.parse({
                ...room,
                state: {
                    ...room.state,
                    ...settings,
                    slots:
                        settings.slots === null
                            ? undefined
                            : (settings.slots ?? room.state.slots)
                }
            });
        }
        case 'MatchStarted': {
            return roomSnapshotSchema.parse({
                ...room,
                state: { ...room.state, name: 'WaitingForLoad' },
                playlist_item_id: payload.playlist_item_id
            });
        }
        case 'MatchCompleted':
        case 'MatchAborted': {
            return roomSnapshotSchema.parse({
                ...room,
                state: { ...room.state, name: 'Open' },
                playlist_item_id: undefined
            });
        }
        case 'UserJoined':
        case 'UserLeft':
        case 'UserKicked':
        case 'UserBanned':
        case 'UserStatusChanged':
        case 'UserModsChanged':
        case 'RefereeAdded':
        case 'RefereeRemoved': {
            return applyUserEvent({ room, name, payload });
        }
        case 'PlaylistItemAdded':
        case 'PlaylistItemChanged':
        case 'PlaylistItemRemoved': {
            return applyPlaylistEvent({ room, name, payload });
        }
        default: {
            return room;
        }
    }
};

class LiveLazerSession {
    private readonly rooms = new Map<number, Room>();
    private readonly roomOwners = new Map<
        number,
        { ownerOsuId: number } | { retryAt: number }
    >();
    private roomOwnerCheckPending = false;
    private readonly joinedGeneration = new Map<number, number>();
    private readonly revisions = new Map<number, number>();
    private readonly listeners = new Set<(event: TransportEvent) => void>();
    private readonly starts = new Map<number, PendingStart>();
    private readonly countdowns = new Map<number, number>();
    private readonly gameplay = new Map<number, GameplayReceipt>();
    private readonly spectatorInvites = new Set<number>();
    private readonly spectatorGrace = new Map<number, Map<number, number>>();
    private readonly spectatorSyncPending = new Set<number>();
    private readonly hub;
    private readonly chat;
    private readonly messageLimiter: OsuMessageLimiter;
    private readonly maxConcurrentRooms: number;
    private pendingRoomCreates = 0;
    private selfOsuId?: number;
    private inventory:
        | { ids: readonly number[]; observedAt: number; generation: number }
        | undefined;
    private inventoryPending: Promise<readonly number[]> | undefined;
    private stopped = false;
    private connecting: Promise<void> | undefined;
    private selfUsername: string | undefined;
    private readonly log: (message: string, error?: DiagnosticFailure) => void;

    constructor(private readonly options: LiveLazerOptions) {
        this.maxConcurrentRooms =
            options.maxConcurrentRooms ?? DEFAULT_MAX_CONCURRENT_ROOMS;
        ensure(
            Number.isInteger(this.maxConcurrentRooms) &&
                this.maxConcurrentRooms >= 1,
            'maxConcurrentRooms must be a positive integer.'
        );
        this.log = options.log ?? (() => {});
        this.hub = createHubSession({ ...options, log: this.log });
        this.chat = createChatSession({
            auth: options.auth,
            clock: options.clock,
            signal: options.signal,
            socketFactory: options.socketFactory,
            selfId: () => this.selfOsuId,
            roomForChannel: (channelId) =>
                [...this.rooms].find(
                    ([, room]) =>
                        (room.chat_channel_id ?? room.channel_id) === channelId
                )?.[0],
            onMessage: (message, roomId) =>
                this.emit({ type: 'chat', message, roomId }),
            onLogout: () =>
                this.emit({
                    type: 'chat-offline',
                    message: 'Чат osu!: требуется повторный вход'
                }),
            onOffline: (message) => this.emit({ type: 'chat-offline', message })
        });
        this.hub.subscribe((name, payload) => this.onHubEvent(name, payload));
        // Pacing uses real timers (setTimeout), so keep its sliding window on
        // the real timer clock rather than a manually-stepped logical clock.
        this.messageLimiter =
            options.messageLimiter ??
            createOsuMessageLimiter({
                onRateLimited: (summary) =>
                    this.log(
                        `osu! outbound chat HTTP 429 (sent=${summary.sent}, delayed=${summary.delayed}, skipped=${summary.skipped}, rateLimited429=${summary.rateLimited429}, queued=${summary.queued})`
                    )
            });
    }

    get connected() {
        return this.hub.connected;
    }
    get generation() {
        return this.hub.generation;
    }
    get chatConnected() {
        return this.chat.connected;
    }
    get chatError() {
        return this.chat.chatError;
    }
    get refereeOsuId() {
        return this.selfOsuId;
    }

    private emit(event: TransportEvent) {
        const checked = transportEventSchema.safeParse(event);
        if (checked.success)
            for (const listener of this.listeners) listener(checked.data);
    }

    private bumpRevision(roomId: number) {
        this.revisions.set(roomId, (this.revisions.get(roomId) ?? 0) + 1);
    }

    private storeRoom(room: Room) {
        this.rooms.set(room.room_id, room);
        this.bumpRevision(room.room_id);
    }

    private rememberRoomOwner(roomId: number, ownerOsuId: number | undefined) {
        if (ownerOsuId !== undefined)
            this.roomOwners.set(roomId, { ownerOsuId });
    }

    private async checkRoomOwner(roomId: number, now: number) {
        const attempt = { retryAt: now + ROOM_OWNER_RETRY_MS };
        const generation = this.hub.generation;
        this.roomOwners.set(roomId, attempt);
        this.roomOwnerCheckPending = true;
        try {
            const room = await this.options.rest.room(roomId);
            const inventory = this.inventory?.ids;
            if (
                this.roomOwners.get(roomId) === attempt &&
                this.hub.generation === generation &&
                inventory?.includes(roomId) &&
                this.currentInventory(inventory) &&
                room.id === roomId
            )
                this.rememberRoomOwner(roomId, room.userId);
        } catch (error) {
            this.log(
                'Could not identify referee room owner',
                diagnosticError(error)
            );
        } finally {
            this.roomOwnerCheckPending = false;
        }
    }

    verifiedForeignRoomIds = (
        rooms: readonly number[],
        unclaimed: readonly number[]
    ): ReadonlySet<number> | undefined => {
        const refereeOsuId = this.selfOsuId;
        if (refereeOsuId === undefined || !this.currentInventory(rooms)) return;
        if (!this.roomOwnerCheckPending) {
            const now = this.options.clock().getTime();
            const candidate = unclaimed.find((roomId) => {
                const owner = this.roomOwners.get(roomId);
                return (
                    rooms.includes(roomId) &&
                    (owner === undefined ||
                        ('retryAt' in owner && owner.retryAt <= now))
                );
            });
            if (candidate !== undefined)
                void this.checkRoomOwner(candidate, now);
        }
        return new Set(
            rooms.filter((roomId) => {
                const owner = this.roomOwners.get(roomId);
                return (
                    owner &&
                    'ownerOsuId' in owner &&
                    owner.ownerOsuId !== refereeOsuId
                );
            })
        );
    };

    private async confirmEmptyIdleRoom(room: Room) {
        if (
            room.state.name !== 'Unknown' ||
            room.users.length > 0 ||
            this.selfOsuId === undefined ||
            !room.state.slots ||
            room.state.slots.length < MIN_ROOM_SEATS ||
            room.state.slots.length > MAX_ROOM_SEATS ||
            room.state.slots?.some(
                (userId) => userId !== null && userId !== this.selfOsuId
            )
        )
            return;
        try {
            const restRoom = await this.options.rest.room(room.room_id);
            if (
                this.rooms.get(room.room_id) !== room ||
                restRoom.id !== room.room_id
            )
                return;
            this.rememberRoomOwner(room.room_id, restRoom.userId);
            if (
                restRoom.status === 'idle' &&
                restRoom.userId === this.selfOsuId
            )
                this.storeRoom(
                    roomSnapshotSchema.parse({
                        ...room,
                        state: { ...room.state, name: 'Open' }
                    })
                );
        } catch (error) {
            this.log(
                'Could not confirm idle referee room',
                diagnosticError(error)
            );
        }
    }

    private invalidateRooms() {
        this.inventory = undefined;
        this.roomOwners.clear();
        this.starts.clear();
        this.countdowns.clear();
        this.gameplay.clear();
        this.spectatorGrace.clear();
        for (const roomId of this.rooms.keys()) this.bumpRevision(roomId);
        this.rooms.clear();
    }

    private captureUnreadyStart({ room, name, payload }: RoomEventInput) {
        const start = this.starts.get(room.room_id);
        if (!start || start.generation !== this.hub.generation) return;
        if (
            name === 'MatchStarted' &&
            payload.playlist_item_id === start.match.playlistId
        ) {
            start.started = true;
            return;
        }
        if (
            name !== 'UserStatusChanged' ||
            payload.status !== 'idle' ||
            start.started ||
            start.interrupted ||
            room.state.name !== 'Open'
        )
            return;
        const evidence = this.peekSnapshot(room.room_id);
        const userId = payload.user_id;
        if (
            !evidence ||
            currentPlaylistItemId(evidence) !== start.match.playlistId ||
            start.match.playlistId === null ||
            typeof userId !== 'number' ||
            !start.match.players.some(({ osuId }) => osuId === userId) ||
            !room.users.some(
                (user) => user.user_id === userId && user.status === 'ready'
            )
        )
            return;
        start.interrupted = true;
        start.culpritOsuId = userId;
        this.emitStartInterruption(start);
    }

    private emitStartInterruption(start: PendingStart) {
        if (
            !start.acknowledged ||
            start.culpritOsuId === undefined ||
            start.match.roomId === null ||
            start.match.playlistId === null
        )
            return;
        this.emit({
            type: 'start-ready-lost',
            matchId: start.match.id,
            roomId: start.match.roomId,
            playlistId: start.match.playlistId,
            generation: start.generation,
            culpritOsuId: start.culpritOsuId
        });
    }

    private captureGameplay({ room, name, payload }: RoomEventInput) {
        const receipt = this.gameplay.get(room.room_id);
        if (!receipt || receipt.generation !== this.hub.generation) return;
        if (name === 'MatchStarted') {
            if (
                !receipt.started &&
                payload.playlist_item_id === receipt.playlistId
            )
                receipt.started = true;
            else this.gameplay.delete(room.room_id);
            return;
        }
        if (name === 'MatchAborted') {
            this.gameplay.delete(room.room_id);
            return;
        }
        if (
            !receipt.started ||
            name !== 'UserStatusChanged' ||
            typeof payload.user_id !== 'number' ||
            (!receipt.observeOutsiders &&
                !receipt.players.includes(payload.user_id))
        )
            return;
        if (payload.status === 'playing') receipt.played.add(payload.user_id);
        if (
            payload.status === 'finished_play' &&
            receipt.played.has(payload.user_id)
        )
            receipt.finished.add(payload.user_id);
    }

    private captureCountdown(
        name: 'CountdownStarted' | 'CountdownStopped',
        payload: unknown
    ) {
        const countdown = matchCountdownEvent.safeParse(payload);
        if (!countdown.success) return;
        const { room_id: roomId, countdown_id: id } = countdown.data;
        if (name === 'CountdownStarted') this.countdowns.set(roomId, id);
        else if (this.countdowns.get(roomId) === id)
            this.countdowns.delete(roomId);
    }

    private observeSpectatorStatus({ room, name, payload }: RoomEventInput) {
        const deadlines = this.spectatorGrace.get(room.room_id);
        if (!deadlines || typeof payload.user_id !== 'number') return;
        if (name === 'UserStatusChanged' && payload.status === 'spectating')
            deadlines.set(payload.user_id, 0);
        if (
            name === 'UserLeft' ||
            name === 'UserKicked' ||
            name === 'UserBanned'
        )
            deadlines.delete(payload.user_id);
    }

    private onHubEvent(name: string, payload: unknown) {
        if (name === 'reconnected') {
            const checked = reconnectedEventSchema.safeParse(payload);
            if (
                this.stopped ||
                !this.hub.connected ||
                !checked.success ||
                checked.data.generation !== this.hub.generation
            )
                return;
            this.invalidateRooms();
            this.emit(checked.data);
            return;
        }
        if (name === 'CountdownStarted' || name === 'CountdownStopped') {
            this.captureCountdown(name, payload);
            return;
        }
        if (!hubEventNames.includes(name as HubEventName)) return;
        const checked = hubRoomEventSchema.safeParse(payload);
        if (!checked.success) {
            emitDiagnostic(this.options.diagnostic, {
                event: 'lazer.inventory.failed',
                stage: 'validate-room',
                generation: this.hub.generation,
                hubConnected: this.hub.connected,
                chatConnected: this.chat.connected,
                ...diagnosticError(checked.error)
            });
            this.invalidateRooms();
            return;
        }
        const room = this.rooms.get(checked.data.room_id);
        if (room) {
            if (
                name === 'MatchStarted' ||
                name === 'MatchAborted' ||
                name === 'MatchCompleted'
            )
                this.countdowns.delete(room.room_id);
            this.captureUnreadyStart({
                room,
                name: name as HubEventName,
                payload: checked.data
            });
            this.captureGameplay({
                room,
                name: name as HubEventName,
                payload: checked.data
            });
            this.observeSpectatorStatus({
                room,
                name: name as HubEventName,
                payload: checked.data
            });
            try {
                this.storeRoom(
                    applyRoomEvent({
                        room,
                        name: name as HubEventName,
                        payload: payload as Record<string, unknown>
                    })
                );
            } catch (error) {
                this.log(
                    'Invalid referee hub room event',
                    diagnosticError(error)
                );
                this.rooms.delete(room.room_id);
                this.bumpRevision(room.room_id);
            }
        }
        this.emit({
            type: 'hub',
            name: name as HubEventName,
            payload: checked.data,
            generation: this.hub.generation
        });
    }

    private pruneRooms(ids: ReadonlySet<number>) {
        const stateByRoom = [
            this.countdowns,
            this.spectatorInvites,
            this.spectatorGrace,
            this.joinedGeneration,
            this.roomOwners
        ];
        for (const state of stateByRoom)
            for (const roomId of state.keys())
                if (!ids.has(roomId)) state.delete(roomId);
        for (const roomId of this.rooms.keys())
            if (!ids.has(roomId)) {
                this.rooms.delete(roomId);
                this.gameplay.delete(roomId);
                this.bumpRevision(roomId);
            }
    }

    private async readInventory(): Promise<readonly number[]> {
        const generation = this.hub.generation;
        let stage: RuntimeDiagnostic['stage'] = 'connection';
        let joiningRoomId: number | undefined;
        try {
            ensure(this.hub.connected && !this.stopped, 'Нет связи с lazer.');
            stage = 'list-rooms';
            const response = await this.hub.invoke('ListRooms');
            stage = 'validate-inventory';
            const answer = listRoomsAnswerSchema.parse(response);
            ensure(
                new Set(answer.room_ids).size === answer.room_ids.length,
                'Повторяющаяся комната в ListRooms.'
            );
            this.pruneRooms(new Set(answer.room_ids));
            for (const roomId of answer.room_ids)
                if (
                    this.joinedGeneration.get(roomId) !== this.hub.generation ||
                    !this.rooms.has(roomId)
                ) {
                    joiningRoomId = roomId;
                    stage = 'join-room';
                    const joinedResponse = await this.hub.invoke(
                        'JoinRoom',
                        roomId
                    );
                    stage = 'validate-room';
                    const joined = parseRoom(joinedResponse, { roomId });
                    this.storeRoom(joined);
                    this.joinedGeneration.set(roomId, this.hub.generation);
                    await this.confirmEmptyIdleRoom(joined);
                }
            joiningRoomId = undefined;
            stage = 'check-generation';
            ensure(
                this.hub.connected && this.hub.generation === generation,
                'Связь с lazer изменилась во время проверки комнат.'
            );
            this.inventory = {
                ids: Object.freeze([...answer.room_ids]),
                observedAt: this.options.clock().getTime(),
                generation
            };
            return this.inventory.ids;
        } catch (error) {
            emitDiagnostic(this.options.diagnostic, {
                event: 'lazer.inventory.failed',
                stage,
                generation,
                hubConnected: this.hub.connected,
                chatConnected: this.chat.connected,
                ...(joiningRoomId === undefined
                    ? {}
                    : { roomId: joiningRoomId }),
                ...diagnosticError(error, inventoryFailureType(stage))
            });
            throw error;
        }
    }

    listRooms = async ({ fresh = false }: { fresh?: boolean } = {}): Promise<
        readonly number[]
    > => {
        const now = this.options.clock().getTime();
        if (
            !fresh &&
            this.inventory &&
            this.inventory.generation === this.hub.generation &&
            now - this.inventory.observedAt <= INVENTORY_REFRESH_MS
        )
            return this.inventory.ids;
        if (this.inventoryPending) return this.inventoryPending;
        const pending = this.readInventory().catch((error: unknown) => {
            this.inventory = undefined;
            this.roomOwners.clear();
            this.log(
                'Failed to read referee room inventory',
                diagnosticError(error)
            );
            throw error;
        });
        this.inventoryPending = pending;
        try {
            return await pending;
        } finally {
            if (this.inventoryPending === pending)
                this.inventoryPending = undefined;
        }
    };

    private roomEvidence(room: Room): RoomEvidence | undefined {
        const current = this.inventory;
        if (
            !current ||
            current.generation !== this.hub.generation ||
            !current.ids.includes(room.room_id)
        )
            return undefined;
        const users = [
            ...room.referees.map((user) => ({
                ...user,
                role: 'referee' as const
            })),
            ...room.users.map((user) => ({
                ...user,
                role:
                    user.status === 'spectating'
                        ? ('spectator' as const)
                        : ('player' as const)
            }))
        ].map((user) => ({
            userId: user.user_id,
            username: user.username,
            role: user.role,
            status: user.status,
            slotId: user.slot_id,
            team: user.team,
            mods: user.mods
        }));
        const gameplay = this.gameplay.get(room.room_id);
        const checked = roomEvidenceSchema.safeParse({
            generation: this.hub.generation,
            revision: this.revisions.get(room.room_id) ?? 0,
            inventory: current.ids,
            observedAt: current.observedAt,
            id: room.room_id,
            name: room.name,
            state: room.state,
            users,
            playlist: room.playlist,
            currentPlaylistItemId: room.playlist_item_id,
            channelId: room.channel_id ?? room.chat_channel_id,
            gameplay:
                gameplay?.started && gameplay.generation === this.hub.generation
                    ? {
                          matchId: gameplay.matchId,
                          playlistId: gameplay.playlistId,
                          generation: gameplay.generation,
                          playedUserIds: [...gameplay.played].toSorted(
                              (a, b) => a - b
                          ),
                          finishedUserIds: [...gameplay.finished].toSorted(
                              (a, b) => a - b
                          )
                      }
                    : undefined
        });
        return checked.success ? Object.freeze(checked.data) : undefined;
    }

    snapshot = async (roomId: number): Promise<RoomEvidence | undefined> => {
        const owned = await this.listRooms();
        if (!owned.includes(roomId)) return undefined;
        let room = this.rooms.get(roomId);
        if (!room) {
            room = parseRoom(await this.invoke('JoinRoom', roomId), { roomId });
            this.storeRoom(room);
            await this.confirmEmptyIdleRoom(room);
            room = this.rooms.get(roomId) ?? room;
        }
        return this.roomEvidence(room);
    };

    confirmExternalRoomOpen = async (
        candidate: RoomEvidence,
        ownerOsuId: number
    ): Promise<RoomEvidence | undefined> => {
        const room = this.rooms.get(candidate.id);
        if (
            !room ||
            !this.currentEvidence(candidate) ||
            !['Unknown', 'Open'].includes(room.state.name) ||
            room.users.length > 0 ||
            !room.referees.some(({ user_id }) => user_id === this.selfOsuId)
        )
            return;
        const restRoom = await this.options.rest.room(candidate.id);
        if (
            restRoom.id !== candidate.id ||
            restRoom.name !== candidate.name ||
            restRoom.userId !== ownerOsuId ||
            restRoom.status !== 'idle' ||
            !this.currentEvidence(candidate)
        )
            return;
        this.rememberRoomOwner(candidate.id, restRoom.userId);
        if (candidate.state.name === 'Open') return candidate;
        this.storeRoom(
            roomSnapshotSchema.parse({
                ...room,
                state: { ...room.state, name: 'Open' }
            })
        );
        return this.peekSnapshot(candidate.id);
    };

    confirmOpen = async (
        candidate: RoomEvidence
    ): Promise<RoomEvidence | undefined> => {
        const room = this.rooms.get(candidate.id);
        if (
            !room ||
            candidate.state.name !== 'Unknown' ||
            !this.currentEvidence(candidate) ||
            !room.referees.some((user) => user.user_id === this.selfOsuId)
        )
            return undefined;
        // Open may include a start countdown; callers must verify saved intent.
        await this.hub.invokeGuarded(
            { method: 'ChangeRoomSettings', arguments_: [candidate.id, {}] },
            () =>
                ensure(
                    this.rooms.get(candidate.id) === room &&
                        this.currentEvidence(candidate),
                    'Room evidence changed before the idle check.'
                )
        );
        if (
            this.rooms.get(candidate.id) !== room ||
            !this.currentEvidence(candidate)
        )
            return undefined;
        const opened = roomSnapshotSchema.parse({
            ...room,
            state: { ...room.state, name: 'Open' }
        });
        this.storeRoom(opened);
        return this.roomEvidence(opened);
    };

    peekSnapshot = (roomId: number): RoomEvidence | undefined => {
        const room = this.rooms.get(roomId);
        if (!room) return undefined;
        const evidence = this.roomEvidence(room);
        return evidence && this.currentEvidence(evidence)
            ? evidence
            : undefined;
    };

    currentEvidence = (candidate: RoomEvidence) => {
        const current = this.inventory;
        const age = this.options.clock().getTime() - candidate.observedAt;
        return (
            this.hub.connected &&
            !this.stopped &&
            candidate.generation === this.hub.generation &&
            candidate.revision === this.revisions.get(candidate.id) &&
            current?.generation === candidate.generation &&
            current.ids.includes(candidate.id) &&
            candidate.inventory.length === current.ids.length &&
            candidate.inventory.every(
                (roomId, index) => roomId === current.ids[index]
            ) &&
            candidate.observedAt === current.observedAt &&
            age >= 0 &&
            age <= EVIDENCE_TTL_MS
        );
    };

    currentGeneration = (generation: number) =>
        this.hub.connected &&
        !this.stopped &&
        this.hub.generation === generation;

    isSpectatorSyncPending = (roomId: number) =>
        this.spectatorSyncPending.has(roomId);

    currentInventory = (rooms: readonly number[]) => {
        const current = this.inventory;
        const age = this.options.clock().getTime() - (current?.observedAt ?? 0);
        return (
            this.hub.connected &&
            !this.stopped &&
            current !== undefined &&
            current.generation === this.hub.generation &&
            current.ids === rooms &&
            age >= 0 &&
            age <= EVIDENCE_TTL_MS
        );
    };

    inventoryObservedAt = (rooms: readonly number[]) =>
        this.currentInventory(rooms) ? this.inventory?.observedAt : undefined;

    currentAbsence = (roomId: number, rooms: readonly number[]) => {
        const current = this.inventory;
        const age = this.options.clock().getTime() - (current?.observedAt ?? 0);
        return (
            this.hub.connected &&
            !this.stopped &&
            current !== undefined &&
            current.generation === this.hub.generation &&
            current.ids === rooms &&
            !rooms.includes(roomId) &&
            age >= 0 &&
            age <= EVIDENCE_TTL_MS
        );
    };

    async connect() {
        if (this.connecting) return this.connecting;
        if (this.stopped || this.options.signal?.aborted)
            throw new DOMException('lazer stopped', 'AbortError');
        const pending = (async () => {
            const me = await this.options.rest.me();
            this.selfOsuId = me.id;
            this.selfUsername = me.username;
            await this.hub.connect();
            await this.chat.connect();
        })();
        this.connecting = pending;
        try {
            await pending;
        } finally {
            if (this.connecting === pending) this.connecting = undefined;
        }
    }

    async reconnectAfterTokenChange() {
        if (this.stopped || this.options.signal?.aborted)
            throw new DOMException('lazer stopped', 'AbortError');
        this.chat.resetAuthState();
        const me = await this.options.rest.me();
        this.selfOsuId = me.id;
        this.selfUsername = me.username;
        this.invalidateRooms();
        const results = await Promise.allSettled([
            this.hub.reconnect(),
            this.chat.reconnect()
        ]);
        const rejected = results.find(
            (result): result is PromiseRejectedResult =>
                result.status === 'rejected'
        );
        if (rejected) throw rejected.reason;
    }

    async maintain() {
        if (this.stopped || this.options.signal?.aborted) return;
        await this.hub.maintain();
        await this.chat.maintain();
        if (
            !this.hub.connected ||
            this.inventory?.generation !== this.hub.generation
        ) {
            this.invalidateRooms();
        }
    }

    async disconnect() {
        if (this.stopped) return;
        this.stopped = true;
        this.messageLimiter.stop();
        this.inventory = undefined;
        this.rooms.clear();
        this.gameplay.clear();
        this.spectatorInvites.clear();
        this.spectatorGrace.clear();
        this.joinedGeneration.clear();
        this.revisions.clear();
        this.selfOsuId = undefined;
        this.selfUsername = undefined;
        await Promise.all([this.hub.disconnect(), this.chat.disconnect()]);
        await this.connecting?.catch(() => {});
        this.listeners.clear();
    }

    private invoke(method: string, ...arguments_: unknown[]) {
        return this.hub.invoke(method, ...arguments_);
    }

    private sendMessage(input: SendRoomMessageInput) {
        return this.messageLimiter.enqueue(
            async () => {
                let channelId =
                    this.rooms.get(input.roomId)?.channel_id ??
                    this.rooms.get(input.roomId)?.chat_channel_id;
                if (!channelId) {
                    const room = await this.options.rest.room(input.roomId);
                    channelId = room.channelId ?? undefined;
                }
                ensure(
                    Number.isSafeInteger(channelId) &&
                        (channelId as number) > 0,
                    'Не найден канал чата комнаты lazer.'
                );
                return this.options.rest.sendMessage({
                    channelId: channelId!,
                    message: input.message
                });
            },
            {
                priority: input.priority ?? 'status',
                isFresh: input.isFresh,
                senderOsuId: this.selfOsuId
            }
        );
    }

    private sendPrivateMessage(input: SendDirectMessageInput) {
        return this.messageLimiter.enqueue(
            () =>
                this.options.rest.sendPrivateMessage({
                    osuId: input.osuId,
                    message: input.message
                }),
            {
                priority: input.priority ?? 'pm',
                isFresh: input.isFresh,
                senderOsuId: this.selfOsuId
            }
        );
    }

    private async isPrivateMessage(input: {
        channelId: number;
        senderId: number;
    }) {
        const generation = this.hub.generation;
        const refereeId = this.selfOsuId;
        if (
            !this.connected ||
            !this.chatConnected ||
            refereeId === undefined ||
            this.stopped
        )
            return false;
        const channel = await this.options.rest.channel(input.channelId);
        return (
            !this.stopped &&
            this.connected &&
            this.chatConnected &&
            this.hub.generation === generation &&
            this.selfOsuId === refereeId &&
            channel.type === 'PM' &&
            channel.users?.length === 2 &&
            channel.users.includes(refereeId) &&
            channel.users.includes(input.senderId)
        );
    }

    private async readEvidence(roomId: number): Promise<RoomEvidence> {
        if (
            !this.inventory ||
            this.inventory.generation !== this.hub.generation ||
            this.options.clock().getTime() - this.inventory.observedAt >
                EVIDENCE_TTL_MS
        )
            await this.listRooms({ fresh: true });
        const evidence = await this.snapshot(roomId);
        ensure(
            evidence !== undefined && this.currentEvidence(evidence),
            'Состояние комнаты устарело или не подтверждено.'
        );
        return evidence;
    }

    private assertExternalRoom({
        match,
        evidence
    }: {
        match: Pick<TransportMatch, 'externalRoomOwnerOsuId' | 'roomName'>;
        evidence: RoomEvidence;
    }) {
        if (match.externalRoomOwnerOsuId === undefined) return;
        ensure(
            this.currentEvidence(evidence) &&
                evidence.name === match.roomName &&
                evidence.users.some(
                    ({ role, userId }) =>
                        role === 'referee' && userId === this.selfOsuId
                ) &&
                evidence.users.every(
                    ({ role, userId }) =>
                        role !== 'referee' ||
                        userId === this.selfOsuId ||
                        userId === match.externalRoomOwnerOsuId
                ),
            'Изменилось подтверждение прав на внешнюю комнату.'
        );
    }

    private async refreshRoomSnapshot(
        roomId: number
    ): Promise<RoomEvidence | undefined> {
        const previous = this.rooms.get(roomId);
        if (!previous) return undefined;
        try {
            const joined = parseRoom(await this.invoke('JoinRoom', roomId), {
                roomId,
                initialState: previous.state.name
            });
            this.storeRoom(joined);
            return this.roomEvidence(this.rooms.get(roomId) ?? joined);
        } catch (error) {
            this.log('Could not refresh room snapshot', diagnosticError(error));
            return undefined;
        }
    }

    private async waitForEvidence({
        roomId,
        predicate,
        message,
        pollLimit = EVIDENCE_POLL_LIMIT
    }: EvidenceWait): Promise<RoomEvidence> {
        for (let poll = 0; poll < pollLimit; poll++) {
            const evidence = await this.readEvidence(roomId);
            if (predicate(evidence)) return evidence;
            await new Promise<void>((resolve) =>
                setTimeout(resolve, EVIDENCE_POLL_DELAY_MS)
            );
        }
        const refreshed = await this.refreshRoomSnapshot(roomId);
        if (
            refreshed &&
            this.currentEvidence(refreshed) &&
            predicate(refreshed)
        )
            return refreshed;
        throw new Error(message);
    }

    private seatPlan(match: TransportMatch, evidence: RoomEvidence) {
        this.assertExternalRoom({ match, evidence });
        ensure(
            evidence.state.name === 'Open' &&
                !evidence.users.some((user) => user.status === 'playing'),
            'Во время карты рассадка не меняется.'
        );
        const refereeId = this.selfOsuId;
        ensure(refereeId !== undefined, 'Не подтверждена личность referee.');
        const users = evidence.users;
        const refereeIds = users
            .filter((user) => user.role === 'referee')
            .map((user) => user.userId);
        const userIds = users.map((user) => user.userId);
        const outsiders = users.filter(
            (user) =>
                (match.externalRoomOwnerOsuId === undefined
                    ? user.role !== 'referee'
                    : user.userId !== refereeId) &&
                !match.players.some((player) => player.osuId === user.userId)
        );
        ensure(
            outsiders.every(
                (user) =>
                    (user.role === 'spectator' &&
                        user.status === 'spectating' &&
                        (match.allowedStreamerOsuIds?.includes(user.userId) ??
                            true)) ||
                    (user.role === 'referee' &&
                        user.userId === match.externalRoomOwnerOsuId)
            ),
            'В комнате есть участник вне допустимого состава.'
        );
        const slots = evidence.state.slots;
        const layout = roomSeatLayout(match);
        ensure(slots !== undefined, 'Неизвестны места комнаты.');
        ensure(
            hasExpectedRoomSeats(slots.length, layout) ||
                slots.length === getRoomSeatCount(layout) + 1,
            'Неверное число мест в комнате.'
        );
        const activeIds = new Set(
            match.activePlayerOsuIds ??
                match.players.map((player) => player.osuId)
        );
        const spectatingPlayerIds = users
            .filter(
                (user) =>
                    !activeIds.has(user.userId) &&
                    user.role === 'spectator' &&
                    user.status === 'spectating' &&
                    match.players.some((player) => player.osuId === user.userId)
            )
            .map((user) => user.userId);
        return {
            slots,
            plan: planSeats({
                slots,
                playerIds: match.players.map((player) => player.osuId),
                spectatingPlayerIds,
                refereeId,
                userIds,
                refereeIds,
                externalRoomOwnerOsuId: match.externalRoomOwnerOsuId,
                streamerSeats: match.streamerSeats,
                allowedStreamerOsuIds: match.allowedStreamerOsuIds
            })
        };
    }

    private async applySeatAction(
        evidence: RoomEvidence,
        action: Exclude<ReturnType<typeof nextSeatAction>, { type: 'done' }>
    ): Promise<RoomEvidence> {
        const roomId = evidence.id;
        if (action.type === 'resize') {
            await this.changeRoomSeats({
                roomId,
                expectedSlots: evidence.state.slots?.length,
                capacity: action.length
            });
            return this.waitForEvidence({
                roomId,
                predicate: (next) => next.state.slots?.length === action.length,
                message: 'Сервер не подтвердил вместимость комнаты.'
            });
        }
        const { userId, slot } = action;
        try {
            await this.invoke('MoveUser', roomId, { user_id: userId, slot });
            return this.waitForEvidence({
                roomId,
                predicate: (next) => next.state.slots?.[slot] === userId,
                message: 'Сервер не подтвердил рассадку; нужна сверка комнаты.'
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (!/already taken|not in (?:the )?room/i.test(message))
                throw error;
            return this.readEvidence(roomId);
        }
    }

    private canChangeRoomSeats(
        current: RoomEvidence | undefined,
        expectedSlots: number | undefined
    ) {
        return (
            current?.state.name === 'Open' &&
            !this.hasPendingStart(current.id) &&
            current.state.slots?.length === expectedSlots &&
            current.users.every(({ status }) => status !== 'ready')
        );
    }

    private changeRoomSeats({
        roomId,
        expectedSlots,
        capacity,
        type,
        beforeInvoke,
        prepare
    }: {
        roomId: number;
        expectedSlots: number | undefined;
        capacity: number;
        type?: 'head_to_head';
        beforeInvoke?: () => void;
        prepare?: () => Promise<void>;
    }) {
        return this.hub.invokeGuarded(
            {
                method: 'ChangeRoomSettings',
                arguments_: [
                    roomId,
                    {
                        ...(type === undefined ? {} : { type }),
                        max_participants: capacity
                    }
                ],
                prepare
            },
            () => {
                const current = this.peekSnapshot(roomId);
                ensure(
                    this.canChangeRoomSeats(current, expectedSlots),
                    'Вместимость нельзя менять после готовности игроков или начала отсчёта.'
                );
                beforeInvoke?.();
            }
        );
    }

    private hasAbsentLockedSlot(match: TransportMatch, evidence: RoomEvidence) {
        if (
            evidence.state.locked !== true ||
            evidence.state.name !== 'Open' ||
            evidence.users.some((user) => user.status === 'playing')
        )
            return false;
        const slots = evidence.state.slots;
        if (!slots) return false;
        const presentIds = new Set(evidence.users.map((user) => user.userId));
        const hasMisplacedAbsentPlayer = slots
            .slice(0, match.players.length)
            .some(
                (id, index) =>
                    id !== null &&
                    !presentIds.has(id) &&
                    match.players[index]?.osuId !== id
            );
        if (hasMisplacedAbsentPlayer) return true;
        const botRefereeSlot = slots[match.players.length] ?? null;
        if (
            botRefereeSlot !== null &&
            !presentIds.has(botRefereeSlot) &&
            botRefereeSlot !== this.refereeOsuId
        )
            return true;
        const layout = roomSeatLayout(match);
        const specOffset = spectatorSlotOffset(layout);
        if (specOffset > match.players.length + 1) {
            const externalOwnerSlot = slots[match.players.length + 1] ?? null;
            if (
                externalOwnerSlot !== null &&
                !presentIds.has(externalOwnerSlot) &&
                externalOwnerSlot !== match.externalRoomOwnerOsuId
            )
                return true;
        }
        const spectatorSlots = slots.slice(specOffset);
        const isAllowedAbsentGuest = (id: number) =>
            (match.allowedStreamerOsuIds?.includes(id) ?? false) ||
            id === match.externalRoomOwnerOsuId;
        if (
            spectatorSlots.some(
                (id) =>
                    id !== null &&
                    !presentIds.has(id) &&
                    !isAllowedAbsentGuest(id)
            )
        )
            return true;
        if (evidence.users.some((user) => user.status === 'ready'))
            return false;
        return spectatorSlots.some((id) => id !== null && !presentIds.has(id));
    }

    private async moveSeats(match: TransportMatch) {
        const roomId = match.roomId;
        ensure(roomId !== null, 'Нет состояния комнаты для рассадки.');
        await this.prepareMatchSpectators(match, roomId);
        try {
            let evidence = await this.readEvidence(roomId);
            if (this.hasAbsentLockedSlot(match, evidence)) {
                await this.unlockSeats(roomId);
                evidence = await this.readEvidence(roomId);
            }
            for (let step = 0; step < SEAT_STEP_LIMIT; step++) {
                const { slots, plan } = this.seatPlan(match, evidence);
                if (evidence.state.locked !== true) {
                    await this.invoke('SetLockState', roomId, { locked: true });
                    evidence = await this.waitForEvidence({
                        roomId,
                        predicate: (next) => next.state.locked === true,
                        message: 'Сервер не подтвердил блокировку мест.'
                    });
                    continue;
                }
                const action = nextSeatAction(slots, plan.target);
                if (action.type === 'done') return;
                evidence = await this.applySeatAction(evidence, action);
            }
            throw new Error('Не удалось восстановить фиксированные слоты.');
        } catch (error) {
            try {
                await this.unlockSeats(roomId);
            } catch (unlockError) {
                const message =
                    error instanceof Error ? error.message : String(error);
                throw new Error(
                    `${message} · ${unlockError instanceof Error ? unlockError.message : 'Не удалось разблокировать места.'}`
                );
            }
            throw error;
        }
    }

    private mapMatches({
        item,
        map,
        match
    }: {
        item: Room['playlist'][number] | undefined;
        map: TransportMatch['pool']['maps'][number];
        match: TransportMatch;
    }) {
        return matchesPlaylistMap({ item, map, mode: match.mode });
    }

    private playlistItemRequest(
        map: TransportMatch['pool']['maps'][number],
        match: TransportMatch
    ) {
        return {
            beatmap_id: map.beatmapId,
            ruleset_id: RULESET_BY_MODE[match.mode],
            required_mods: map.requiredMods,
            allowed_mods: map.allowedMods,
            freestyle: false
        };
    }

    private async syncPlaylistLength({
        roomId,
        match,
        desired,
        evidence: initialEvidence
    }: {
        roomId: number;
        match: TransportMatch;
        desired: ReturnType<typeof planPlaylist>;
        evidence: RoomEvidence;
    }) {
        let evidence = initialEvidence;
        const active = () => upcomingPlaylist(evidence);
        const remove = async (item: RoomEvidence['playlist'][number]) => {
            await this.invoke('RemovePlaylistItem', roomId, {
                playlist_item_id: item.id
            });
            evidence = await this.waitForEvidence({
                roomId,
                predicate: (next) =>
                    !next.playlist.some(
                        (playlistItem) => playlistItem.id === item.id
                    ),
                message: 'Сервер не подтвердил удаление карты.'
            });
        };
        for (const item of active()) {
            const isBanned = match.pool.maps.some(
                (map) =>
                    map.beatmapId === item.beatmap_id &&
                    match.bans.includes(map.code)
            );
            if (isBanned && active().length > 1) await remove(item);
        }
        while (active().length > desired.length) await remove(active().at(-1)!);
        while (active().length < desired.length) {
            const length = active().length;
            await this.invoke(
                'AddPlaylistItem',
                roomId,
                this.playlistItemRequest(desired[length]!, match)
            );
            evidence = await this.waitForEvidence({
                roomId,
                predicate: (next) =>
                    upcomingPlaylist(next).length === length + 1,
                message: 'Сервер не подтвердил добавление карты.'
            });
        }
        return evidence;
    }

    private async syncPlaylistOrder({
        roomId,
        match,
        desired,
        evidence: initialEvidence
    }: {
        roomId: number;
        match: TransportMatch;
        desired: ReturnType<typeof planPlaylist>;
        evidence: RoomEvidence;
    }) {
        let evidence = initialEvidence;
        const active = () => upcomingPlaylist(evidence);
        const order = [...[...desired.keys()].slice(1), 0];
        for (const index of order) {
            const item = active()[index];
            const map = desired[index]!;
            if (this.mapMatches({ item, map, match })) continue;
            ensure(item, 'Слот плейлиста исчез во время синхронизации.');
            await this.invoke('EditPlaylistItem', roomId, {
                playlist_item_id: item.id,
                ...this.playlistItemRequest(map, match)
            });
            evidence = await this.waitForEvidence({
                roomId,
                predicate: (next) =>
                    this.mapMatches({
                        item: next.playlist.find(
                            (playlistItem) => playlistItem.id === item.id
                        ),
                        map,
                        match
                    }),
                message: 'Сервер не подтвердил карту или моды.'
            });
        }
        return evidence;
    }

    private async retireInterruptedItems({
        match,
        desired,
        evidence: initial
    }: {
        match: TransportMatch;
        desired: ReturnType<typeof planPlaylist>;
        evidence: RoomEvidence;
    }) {
        const retired = new Set([
            ...(match.voidedPlaylistIds ?? []),
            ...match.attempts
                .filter(
                    ({ kind }) =>
                        kind === 'ready-forfeit' || kind === 'absence-forfeit'
                )
                .map(({ playlistId }) => playlistId)
        ]);
        let evidence = initial;
        for (const item of upcomingPlaylist(initial).filter(({ id }) =>
            retired.has(id)
        )) {
            if (upcomingPlaylist(evidence).length === 1) {
                await this.invoke(
                    'AddPlaylistItem',
                    evidence.id,
                    this.playlistItemRequest(desired[0]!, match)
                );
                evidence = await this.waitForEvidence({
                    roomId: evidence.id,
                    predicate: (next) =>
                        upcomingPlaylist(next).some(
                            ({ id }) => !retired.has(id)
                        ),
                    message:
                        'The server did not add a fresh retry playlist item.'
                });
            }
            const candidate = evidence;
            await this.hub.invokeGuarded(
                {
                    method: 'RemovePlaylistItem',
                    arguments_: [evidence.id, { playlist_item_id: item.id }]
                },
                () =>
                    ensure(
                        this.currentEvidence(candidate) &&
                            candidate.state.name === 'Open',
                        'Retry playlist evidence changed before retirement.'
                    )
            );
            evidence = await this.waitForEvidence({
                roomId: evidence.id,
                predicate: (next) =>
                    !next.playlist.some(({ id }) => id === item.id),
                message:
                    'The server did not retire the interrupted playlist item.'
            });
        }
        return evidence;
    }

    private async syncPlaylist(match: TransportMatch): Promise<number> {
        const roomId = match.roomId;
        ensure(roomId !== null, 'Нет состояния комнаты для плейлиста.');
        const desired = planPlaylist(match);
        const recorded = new Map(
            match.attempts.map((attempt) => [attempt.playlistId, attempt.map])
        );
        let evidence = await this.readEvidence(roomId);
        if (evidence.state.name === 'Unknown') {
            const confirmed = await this.confirmOpen(evidence);
            if (confirmed) evidence = confirmed;
        }
        this.assertExternalRoom({ match, evidence });
        ensure(
            evidence.state.name === 'Open',
            'Состояние комнаты не позволяет менять плейлист.'
        );
        // The native host limit counts upcoming items, excluding played history.
        ensure(
            upcomingPlaylist(evidence).length <= MAX_PLAYLIST_ITEMS,
            'Плейлист не может содержать больше 50 активных карт.'
        );
        evidence = await this.retireInterruptedItems({
            match,
            desired,
            evidence
        });
        evidence = await this.waitForEvidence({
            roomId,
            predicate: (current) => {
                evidence = current;
                const upcoming = upcomingPlaylist(evidence);
                return (
                    !upcoming.some((item) => recorded.has(item.id)) &&
                    (current.currentPlaylistItemId === null ||
                        current.currentPlaylistItemId === undefined ||
                        upcoming[0]?.id === current.currentPlaylistItemId)
                );
            },
            message: 'Сервер не подтвердил плейлист; нужна сверка комнаты.'
        });
        ensure(
            evidence.playlist
                .filter((item) => item.was_played === true)
                .every((item) => {
                    if (match.voidedPlaylistIds?.includes(item.id)) return true;
                    const mapCode = recorded.get(item.id);
                    const map = match.pool.maps.find(
                        (candidate) => candidate.code === mapCode
                    );
                    return (
                        map !== undefined &&
                        item.beatmap_id === map.beatmapId &&
                        this.mapMatches({ item, map, match })
                    );
                }),
            'В комнате есть неучтённая сыгранная карта; нужна сверка.'
        );
        evidence = await this.syncPlaylistLength({
            roomId,
            match,
            desired,
            evidence
        });
        evidence = await this.syncPlaylistOrder({
            roomId,
            match,
            desired,
            evidence
        });
        evidence = await this.readEvidence(roomId);
        const upcoming = upcomingPlaylist(evidence);
        ensure(
            upcoming.length === desired.length &&
                upcoming.every((item, index) =>
                    this.mapMatches({ item, map: desired[index]!, match })
                ),
            'Сервер не подтвердил плейлист; нужна сверка комнаты.'
        );
        const playlistId = upcoming[0]?.id;
        ensure(
            playlistId !== undefined && !recorded.has(playlistId),
            'Новая попытка требует отдельного playlist ID.'
        );
        return playlistId;
    }

    private users(roomId: number) {
        const room = this.rooms.get(roomId);
        if (!room) return [];
        const evidence = this.roomEvidence(room);
        if (!evidence || !this.currentEvidence(evidence)) return [];
        return evidence.users
            .filter((user) => user.role === 'player')
            .flatMap((user) => {
                const status = readPlayerStatus(user.status);
                return status ? [{ userId: user.userId, status }] : [];
            });
    }

    private activeOwnedRoomCount(): number {
        let count = 0;
        for (const roomId of this.rooms.keys()) {
            const owner = this.roomOwners.get(roomId);
            if (
                owner === undefined ||
                !('ownerOsuId' in owner) ||
                this.selfOsuId === undefined ||
                owner.ownerOsuId === this.selfOsuId
            ) {
                count += 1;
            }
        }
        return count;
    }

    private assertRoomCap(): void {
        ensure(
            this.activeOwnedRoomCount() + this.pendingRoomCreates <
                this.maxConcurrentRooms,
            `Concurrent owned room cap reached (max ${String(this.maxConcurrentRooms)}).`
        );
    }

    private async makeRoom(request: unknown) {
        this.assertRoomCap();
        this.pendingRoomCreates += 1;
        try {
            return await this.invoke('MakeRoom', request);
        } finally {
            this.pendingRoomCreates -= 1;
        }
    }

    private async create(match: TransportMatch) {
        this.assertRoomCap();
        const map = match.pool.maps.find((candidate) => !candidate.tb);
        ensure(map !== undefined, 'В пуле нет карты для создания комнаты.');
        const layout = roomSeatLayout(match);
        const request = z
            .object({
                ruleset_id: z.number().int().nonnegative(),
                beatmap_id: z.number().int().positive(),
                name: z.string().min(1).max(MAX_ROOM_NAME),
                max_participants: z
                    .number()
                    .int()
                    .min(minRoomSeats(layout))
                    .max(MAX_ROOM_SEATS)
            })
            .parse({
                ruleset_id: RULESET_BY_MODE[match.mode],
                beatmap_id: map.beatmapId,
                name: match.roomName,
                max_participants: getRoomSeatCount(layout)
            });
        const generation = this.hub.generation;
        this.pendingRoomCreates += 1;
        let room: Room;
        try {
            room = parseRoom(await this.invoke('MakeRoom', request), {
                initialState: 'Open'
            });
            ensure(
                this.hub.connected && this.hub.generation === generation,
                'Связь с lazer изменилась во время создания комнаты.'
            );
            this.storeRoom(room);
            this.joinedGeneration.set(room.room_id, generation);
            this.rememberRoomOwner(room.room_id, this.selfOsuId);
        } finally {
            this.pendingRoomCreates -= 1;
        }
        await this.waitForInventory(
            (rooms) => rooms.includes(room.room_id),
            'Сервер не подтвердил создание комнаты.'
        );
        return room.room_id;
    }

    private async waitForInventory(
        predicate: (rooms: readonly number[]) => boolean,
        message: string
    ) {
        for (let poll = 0; poll < EVIDENCE_POLL_LIMIT; poll++) {
            const rooms = await this.listRooms({ fresh: true });
            if (predicate(rooms)) return rooms;
            await new Promise<void>((resolve) =>
                setTimeout(resolve, EVIDENCE_POLL_DELAY_MS)
            );
        }
        throw new Error(message);
    }

    private async setup(match: TransportMatch) {
        const roomId = match.roomId;
        ensure(roomId !== null, 'Нет комнаты для настройки.');
        let evidence = await this.readEvidence(roomId);
        if (evidence.state.name === 'Unknown') {
            evidence = (await this.confirmOpen(evidence)) ?? evidence;
        }
        this.assertExternalRoom({ match, evidence });
        ensure(
            evidence.state.name === 'Open',
            'Состояние комнаты не подтверждено для настройки.'
        );
        const capacity = getRoomSeatCount(roomSeatLayout(match));
        const isConfigured = (current: RoomEvidence) =>
            (current.state.type === 'head_to_head' ||
                this.rooms.get(roomId)?.type === 'head_to_head') &&
            (match.allowedStreamerOsuIds === undefined
                ? current.state.slots?.length === capacity
                : (current.state.slots?.length ?? 0) >= capacity);
        if (!isConfigured(evidence)) {
            await this.changeRoomSeats({
                roomId,
                expectedSlots: evidence.state.slots?.length,
                type: 'head_to_head',
                capacity
            });
            await this.waitForEvidence({
                roomId,
                predicate: isConfigured,
                message: 'Сервер не подтвердил настройки комнаты.'
            });
        }
        await this.moveSeats(match);
        await this.syncPlaylist(match);
    }

    private async apply(match: TransportMatch) {
        ensure(match.current, 'Не выбрана карта.');
        return this.syncPlaylist(match);
    }

    private validateStartRoster(match: SeatedMatch, evidence: RoomEvidence) {
        this.assertExternalRoom({ match, evidence });
        ensure(
            (this.rooms.get(evidence.id)?.type ?? evidence.state.type) ===
                'head_to_head',
            'Комната больше не Head to Head.'
        );
        const refereeId = this.selfOsuId;
        const slots = evidence.state.slots;
        const contestantIds = new Set(
            match.players.map((player) => player.osuId)
        );
        const activeIds = new Set(
            match.activePlayerOsuIds ??
                match.players.map((player) => player.osuId)
        );
        const guests = evidence.users.filter(
            (user) =>
                user.userId !== refereeId &&
                (!contestantIds.has(user.userId) ||
                    (!activeIds.has(user.userId) && user.role === 'spectator'))
        );
        const layout = roomSeatLayout(match);
        const legalGuests = guests.every((guest) => {
            if (
                contestantIds.has(guest.userId) &&
                !activeIds.has(guest.userId)
            ) {
                return (
                    guest.role === 'spectator' &&
                    guest.status === 'spectating' &&
                    slots !== undefined &&
                    hasExpectedRoomSeats(slots.length, layout) &&
                    slots
                        .slice(spectatorSlotOffset(layout))
                        .includes(guest.userId)
                );
            }
            return isGuestSeat(guest, { slots, layout });
        });
        if (match.allowedStreamerOsuIds !== undefined && !legalGuests)
            throw new StartNotSentError('Ожидаем подтверждение мест зрителей.');
        ensure(
            refereeId !== undefined &&
                evidence.state.locked === true &&
                slots !== undefined &&
                hasExpectedRoomSeats(slots.length, layout) &&
                match.players.every((player, index) =>
                    activeIds.has(player.osuId)
                        ? slots[index] === player.osuId
                        : slots[index] === null || slots[index] === player.osuId
                ) &&
                slots[match.players.length] === refereeId &&
                evidence.users.some(
                    ({ role, userId }) =>
                        role === 'referee' && userId === refereeId
                ),
            'Перед стартом изменилась рассадка; нужна сверка.'
        );
        const contestants = evidence.users.filter(
            (user) => user.role === 'player' && contestantIds.has(user.userId)
        );
        const presentUserIds = new Set(
            evidence.users.map(({ userId }) => userId)
        );
        const guestIds = new Set(guests.map(({ userId }) => userId));
        const guestSlots = slots
            .slice(spectatorSlotOffset({ playerCount: match.players.length }))
            .filter((id) => id !== null);
        const isAllowedAbsentSlot = (id: number) =>
            !presentUserIds.has(id) &&
            ((match.allowedStreamerOsuIds?.includes(id) ?? false) ||
                id === match.externalRoomOwnerOsuId);
        ensure(
            guests.length === guestIds.size &&
                [...guestIds].every((id) => guestSlots.includes(id)) &&
                guestSlots.every(
                    (id) => guestIds.has(id) || isAllowedAbsentSlot(id)
                ) &&
                legalGuests,
            'В комнате есть пользователь вне разрешённых мест.'
        );
        return contestants;
    }

    private validateStart(
        match: TransportMatch,
        evidence: RoomEvidence | undefined
    ) {
        const roomId = match.roomId;
        ensure(
            roomId !== null && match.playlistId !== null,
            'Нет текущей карты комнаты.'
        );
        ensure(
            evidence !== undefined && this.currentEvidence(evidence),
            'Доказательство комнаты устарело.'
        );
        const map = match.pool.maps.find(
            (candidate) => candidate.code === match.current
        );
        const currentId = currentPlaylistItemId(evidence);
        ensure(
            map !== undefined &&
                currentId === match.playlistId &&
                this.mapMatches({
                    item: evidence.playlist.find(
                        (item) => item.id === currentId
                    ),
                    map,
                    match
                }),
            'Перед стартом изменились карта или моды.'
        );
        ensure(
            evidence.state.name === 'Open',
            'Комната уже запущена или закрыта.'
        );
        const contestants = this.validateStartRoster(match, evidence);
        const activeIds =
            match.activePlayerOsuIds ??
            match.players.map((player) => player.osuId);
        const activeIdSet = new Set(activeIds);
        const activeContestants = contestants.filter((user) =>
            activeIdSet.has(user.userId)
        );
        const inactiveContestants = contestants.filter(
            (user) => !activeIdSet.has(user.userId)
        );
        if (
            inactiveContestants.length > 0 ||
            activeContestants.length !== activeIdSet.size ||
            !activeIds.every((osuId) =>
                activeContestants.some(
                    (user) => user.userId === osuId && user.status === 'ready'
                )
            )
        )
            throw new StartNotSentError();
        if (
            activeContestants.some(
                (user) =>
                    readPlayerReadiness({ mode: match.mode, map, user }) !==
                    'ready'
            )
        )
            throw new StartNotSentError(
                'Optional mod settings do not match the pool or could not be verified. StartMatch was not sent.'
            );
    }

    private async start(match: TransportMatch) {
        const roomId = match.roomId;
        const playlistId = match.playlistId;
        ensure(roomId !== null, 'Нет текущей карты комнаты.');
        ensure(playlistId !== null, 'No current playlist item.');
        await this.prepareMatchSpectators(match, roomId);
        this.validateStart(match, await this.readEvidence(roomId));
        const start: PendingStart = {
            match,
            generation: this.hub.generation,
            interrupted: false,
            started: false,
            acknowledged: false
        };
        try {
            await this.hub.invokeGuarded(
                {
                    method: 'StartMatch',
                    arguments_: [roomId, { countdown: START_COUNTDOWN_SECONDS }]
                },
                () => {
                    const evidence = this.peekSnapshot(roomId);
                    this.validateStart(match, evidence);
                    ensure(
                        !this.starts.has(roomId),
                        'A StartMatch is already pending for this room.'
                    );
                    this.starts.set(roomId, start);
                    this.gameplay.set(roomId, {
                        matchId: match.id,
                        playlistId,
                        generation: start.generation,
                        players: match.players.map(({ osuId }) => osuId),
                        observeOutsiders:
                            match.streamerSeats !== undefined ||
                            match.allowedStreamerOsuIds !== undefined ||
                            this.spectatorInvites.has(roomId) ||
                            evidence?.users.some(
                                ({ role }) => role === 'spectator'
                            ) === true,
                        started: false,
                        played: new Set(),
                        finished: new Set()
                    });
                }
            );
            ensure(
                this.connected &&
                    this.hub.generation === start.generation &&
                    this.starts.get(roomId) === start,
                'Start confirmation belongs to an expired connection.'
            );
            start.acknowledged = true;
            this.emitStartInterruption(start);
            await this.waitForEvidence({
                roomId,
                predicate: (current) => {
                    if (start.interrupted) throw new StartInterruptedError();
                    return (
                        (current.state.name === 'WaitingForLoad' ||
                            current.state.name === 'Playing') &&
                        current.currentPlaylistItemId === match.playlistId
                    );
                },
                message: 'Старт не подтверждён состоянием комнаты.',
                pollLimit: START_CONFIRM_POLL_LIMIT
            });
        } catch (error) {
            if (start.interrupted && start.acknowledged)
                throw new StartInterruptedError();
            throw error;
        } finally {
            if (this.starts.get(roomId) === start) this.starts.delete(roomId);
        }
    }

    private async cancellationEvidence(match: TransportMatch) {
        ensure(
            match.roomId !== null && match.playlistId !== null,
            'No start attempt to cancel.'
        );
        const evidence = await this.readEvidence(match.roomId);
        const history = await this.options.rest.history(match.roomId);
        this.validateStartRoster(match, evidence);
        const map = match.pool.maps.find(({ code }) => code === match.current);
        const item = evidence.playlist.find(
            ({ id }) => id === match.playlistId
        );
        ensure(
            this.currentEvidence(evidence) &&
                this.selfOsuId !== undefined &&
                history.room.id === match.roomId &&
                history.room.userId ===
                    (match.externalRoomOwnerOsuId ?? this.selfOsuId) &&
                evidence.users.some(
                    ({ userId, role }) =>
                        userId === this.selfOsuId && role === 'referee'
                ) &&
                evidence.state.locked === true &&
                evidence.state.type === 'head_to_head' &&
                map !== undefined &&
                this.mapMatches({ item, map, match }),
            'The owned start attempt could not be verified.'
        );
        const accounted = new Set([
            ...match.attempts.map(({ playlistId }) => playlistId),
            ...(match.voidedPlaylistIds ?? []),
            match.playlistId
        ]);
        ensure(
            history.events.every(
                (event) =>
                    !event.eventType.startsWith('game_') ||
                    (event.playlistItemId !== null &&
                        event.playlistItemId !== undefined &&
                        accounted.has(event.playlistItemId))
            ),
            'The room has an unaccounted game attempt.'
        );
        const events = history.events
            .filter((event) => event.playlistItemId === match.playlistId)
            .toSorted((a, b) => a.id - b.id);
        ensure(
            events.length === 0 ||
                (events[0]?.eventType === 'game_started' &&
                    (events.length === 1 ||
                        (events.length === 2 &&
                            (events[1]?.eventType === 'game_aborted' ||
                                events[1]?.eventType === 'game_completed')))),
            'The start attempt restarted or has unknown game history; cancellation is unsafe.'
        );
        ensure(
            events.length > 0 || item?.was_played === false,
            'The start attempt is not confirmed as unplayed.'
        );
        const aborted = events.at(-1)?.eventType === 'game_aborted';
        const completed = events.at(-1)?.eventType === 'game_completed';
        ensure(
            !completed || item?.was_played === true,
            'The completed start attempt is not marked as played.'
        );
        const currentId =
            evidence.currentPlaylistItemId ??
            history.currentId ??
            currentPlaylistItemId(evidence);
        ensure(
            aborted || completed || currentId === match.playlistId,
            'The selected start attempt changed.'
        );
        return {
            evidence,
            history,
            aborted,
            completed,
            running: events.length === 1
        };
    }

    private async confirmCancelledOpen(match: TransportMatch) {
        const proof = await this.cancellationEvidence(match);
        const candidate = proof.evidence;
        ensure(
            !proof.running &&
                proof.history.room.status === 'idle' &&
                !candidate.users.some(({ status }) => status === 'playing'),
            'The room has not returned to idle.'
        );
        await this.hub.invokeGuarded(
            { method: 'ChangeRoomSettings', arguments_: [candidate.id, {}] },
            () =>
                ensure(
                    this.currentEvidence(candidate),
                    'Cancellation proof changed before confirming idle.'
                )
        );
        ensure(
            this.currentEvidence(candidate),
            'Cancellation proof changed while confirming idle.'
        );
        const room = this.rooms.get(candidate.id)!;
        if (room.state.name !== 'Open')
            this.storeRoom(
                roomSnapshotSchema.parse({
                    ...room,
                    state: { ...room.state, name: 'Open' }
                })
            );
        const evidence = this.peekSnapshot(candidate.id);
        ensure(evidence !== undefined, 'Idle cancellation evidence expired.');
        return { ...proof, evidence };
    }

    private async stopStartCountdown(
        match: TransportMatch,
        candidate: RoomEvidence
    ) {
        try {
            await this.hub.invokeGuarded(
                { method: 'StopMatchCountdown', arguments_: [candidate.id] },
                () =>
                    ensure(
                        this.currentEvidence(candidate),
                        'Countdown evidence changed before cancellation.'
                    )
            );
        } catch (error) {
            // Error 8 proves only that no countdown exists; verify idle/history separately.
            if (
                !(error instanceof Error) ||
                !error.message.includes(
                    'RefereeHubException: Error 8: No active match start countdown.'
                )
            )
                throw error;
        }
        return this.cancellationEvidence(match);
    }

    private assertRemakeRoom(
        roomId: number,
        match?: Pick<TransportMatch, 'externalRoomOwnerOsuId' | 'roomName'>
    ): RoomEvidence {
        const current = this.peekSnapshot(roomId);
        ensure(
            current !== undefined && this.currentEvidence(current),
            'Room evidence is no longer current for remake.'
        );
        if (match !== undefined) {
            this.assertExternalRoom({ match, evidence: current });
            ensure(
                current.name === match.roomName &&
                    current.users.some(
                        ({ role, userId }) =>
                            role === 'referee' && userId === this.selfOsuId
                    ),
                'Комната больше не соответствует матчу.'
            );
        }
        return current;
    }

    private async stopCountdownForRemake(
        roomId: number,
        match?: Pick<TransportMatch, 'externalRoomOwnerOsuId' | 'roomName'>
    ): Promise<void> {
        try {
            await this.hub.invokeGuarded(
                { method: 'StopMatchCountdown', arguments_: [roomId] },
                () => {
                    this.assertRemakeRoom(roomId, match);
                }
            );
        } catch (error) {
            if (
                !(error instanceof Error) ||
                !error.message.includes(
                    'RefereeHubException: Error 8: No active match start countdown.'
                )
            )
                throw error;
        }
    }

    private abortForRemake = async (
        roomId: number,
        match?: Pick<TransportMatch, 'externalRoomOwnerOsuId' | 'roomName'>
    ): Promise<RoomEvidence> => {
        let evidence = await this.readEvidence(roomId);
        this.assertRemakeRoom(roomId, match);
        if (
            evidence.state.name === 'Open' ||
            evidence.state.name === 'Unknown'
        ) {
            await this.stopCountdownForRemake(roomId, match);
        }
        const history = await this.options.rest.history(roomId);
        evidence = await this.readEvidence(roomId);
        const playing =
            evidence.state.name === 'WaitingForLoad' ||
            evidence.state.name === 'Playing' ||
            history.room.status === 'playing' ||
            evidence.users.some(({ status }) => status === 'playing');
        if (playing) {
            let aborted = true;
            try {
                await this.hub.invokeGuarded(
                    { method: 'AbortMatch', arguments_: [roomId] },
                    () => {
                        const current = this.assertRemakeRoom(roomId, match);
                        if (
                            current.state.name === 'Open' &&
                            !current.users.some(
                                ({ status }) => status === 'playing'
                            )
                        ) {
                            throw new StartNotSentError();
                        }
                    }
                );
            } catch (error) {
                if (error instanceof StartNotSentError) aborted = false;
                else throw error;
            }
            evidence = aborted
                ? await this.waitForEvidence({
                      roomId,
                      predicate: (current) =>
                          current.state.name === 'Open' &&
                          !current.users.some(
                              ({ status }) => status === 'playing'
                          ),
                      message:
                          'Сервер не подтвердил остановку карты для переигровки.'
                  })
                : await this.readEvidence(roomId);
        }
        if (evidence.state.name !== 'Open') {
            const confirmed = await this.confirmOpen(evidence);
            ensure(
                confirmed !== undefined && confirmed.state.name === 'Open',
                'Комната не вернулась в состояние Open для переигровки.'
            );
            return confirmed;
        }
        return evidence;
    };

    private async cancelStart(
        match: TransportMatch,
        cancellation: StartCancellation
    ): Promise<{
        status: 'stopped' | 'aborted' | 'continued';
        evidence: RoomEvidence;
    }> {
        ensure(
            match.players.some(
                ({ osuId }) => osuId === cancellation.culpritOsuId
            ),
            'Unknown countdown player.'
        );
        const ensureGeneration = (evidence: RoomEvidence) =>
            ensure(
                !cancellation.afterStart ||
                    evidence.generation === cancellation.expectedGeneration,
                'The one-sided start belongs to an expired connection.'
            );
        let proof = await this.cancellationEvidence(match);
        ensureGeneration(proof.evidence);
        if (
            !proof.aborted &&
            !proof.completed &&
            (proof.evidence.state.name === 'Open' ||
                proof.evidence.state.name === 'Unknown')
        )
            proof = await this.stopStartCountdown(match, proof.evidence);
        ensureGeneration(proof.evidence);
        if (proof.completed)
            return { status: 'continued', evidence: proof.evidence };
        if (proof.aborted || !proof.running) {
            const idle = await this.confirmCancelledOpen(match);
            ensureGeneration(idle.evidence);
            if (idle.completed)
                return { status: 'continued', evidence: idle.evidence };
            return {
                status: idle.aborted ? 'aborted' : 'stopped',
                evidence: idle.evidence
            };
        }
        const active = (evidence: RoomEvidence) =>
            activeStartPlayers({ match, cancellation, evidence });
        ensure(
            proof.running && proof.history.room.status === 'playing',
            'A running start attempt could not be verified.'
        );
        if (active(proof.evidence).both)
            return { status: 'continued', evidence: proof.evidence };
        ensure(
            active(proof.evidence).one,
            'A one-sided game start could not be verified.'
        );
        const candidate = proof.evidence;
        await this.hub.invokeGuarded(
            { method: 'AbortMatch', arguments_: [candidate.id] },
            () =>
                ensure(
                    this.currentEvidence(candidate) &&
                        (!cancellation.afterStart ||
                            candidate.generation ===
                                cancellation.expectedGeneration) &&
                        active(candidate).one,
                    'One-sided gameplay evidence changed before abort.'
                )
        );
        const idle = await this.confirmCancelledOpen(match);
        ensureGeneration(idle.evidence);
        ensure(
            idle.aborted,
            'The server did not confirm the aborted game attempt.'
        );
        return { status: 'aborted', evidence: idle.evidence };
    }

    private async close(
        roomId: number,
        match?: Pick<TransportMatch, 'externalRoomOwnerOsuId' | 'roomName'>
    ) {
        if (match?.externalRoomOwnerOsuId === undefined)
            await this.invoke('CloseRoom', roomId);
        else {
            const evidence = await this.readEvidence(roomId);
            const room = await this.options.rest.room(roomId);
            ensure(
                room.name === match.roomName &&
                    room.userId === match.externalRoomOwnerOsuId,
                'Владелец или название внешней комнаты не подтверждены.'
            );
            await this.hub.invokeGuarded(
                { method: 'CloseRoom', arguments_: [roomId] },
                () => this.assertExternalRoom({ match, evidence })
            );
        }
        await this.waitForInventory(
            (rooms) => !rooms.includes(roomId),
            'Сервер не подтвердил закрытие комнаты.'
        );
        this.rooms.delete(roomId);
        this.roomOwners.delete(roomId);
        this.gameplay.delete(roomId);
        this.countdowns.delete(roomId);
        this.spectatorInvites.delete(roomId);
        this.spectatorGrace.delete(roomId);
    }

    private async invitePlayer(roomId: number, osuId: number): Promise<void> {
        ensure(Number.isSafeInteger(roomId) && roomId > 0, 'Неверная комната.');
        ensure(Number.isSafeInteger(osuId) && osuId > 0, 'Неверный osu! ID.');
        await this.invoke('InvitePlayer', roomId, osuId);
    }

    private hasPendingStart(roomId: number) {
        return this.starts.has(roomId) || this.countdowns.has(roomId);
    }

    private assertSpectatorRoom(match: MatchSpectatorRoom, room: RoomEvidence) {
        this.assertExternalRoom({ match, evidence: room });
        const owner = this.roomOwners.get(room.id);
        ensure(
            room.name === match.roomName &&
                room.users.some(
                    ({ role, userId }) =>
                        role === 'referee' && userId === this.selfOsuId
                ) &&
                (!owner ||
                    !('ownerOsuId' in owner) ||
                    owner.ownerOsuId ===
                        (match.externalRoomOwnerOsuId ?? this.selfOsuId)),
            'Комната больше не соответствует матчу.'
        );
    }

    private adjustSpectator({
        user,
        match,
        slots,
        deadlines
    }: {
        user: RoomEvidence['users'][number];
        match: MatchSpectatorSync;
        slots: readonly (number | null)[];
        deadlines: Map<number, number>;
    }): SpectatorAdjustment {
        const osuId = user.userId;
        if (user.role === 'referee') return { type: 'waiting' };
        if (!match.allowedStreamerOsuIds.includes(osuId))
            return { type: 'kick', osuId };
        if (user.status !== 'spectating') {
            const now = this.options.clock().getTime();
            const deadline =
                deadlines.get(osuId) ?? now + SPECTATOR_JOIN_GRACE_MS;
            deadlines.set(osuId, deadline);
            return (user.status === undefined || user.status === 'idle') &&
                now < deadline
                ? { type: 'waiting' }
                : { type: 'kick', osuId };
        }
        deadlines.set(osuId, 0);
        const layout = roomSeatLayout(match);
        if (isGuestSeat(user, { slots, layout })) return { type: 'unchanged' };
        if (!slots.includes(osuId)) return { type: 'waiting' };
        const slot = slots.indexOf(null, spectatorSlotOffset(layout));
        return slot === -1
            ? { type: 'kick', osuId }
            : { type: 'move', osuId, slot };
    }

    private hasDisallowedAbsentSpectatorSlot({
        match,
        room,
        presentIds
    }: {
        match: MatchSpectatorSync;
        room: RoomEvidence;
        presentIds: ReadonlySet<number>;
    }) {
        return (
            room.state.locked === true &&
            (room.state.slots
                ?.slice(
                    spectatorSlotOffset({
                        playerCount: match.playerIds.length
                    })
                )
                .some(
                    (id) =>
                        id !== null &&
                        !presentIds.has(id) &&
                        id !== match.externalRoomOwnerOsuId &&
                        !match.allowedStreamerOsuIds.includes(id)
                ) ??
                false)
        );
    }

    private spectatorAdjustment({
        match,
        room,
        deadlines
    }: {
        match: MatchSpectatorSync;
        room: RoomEvidence;
        deadlines: Map<number, number>;
    }): SpectatorAdjustment {
        const slots = room.state.slots;
        if (!slots) return { type: 'waiting' };
        const presentIds = new Set(room.users.map(({ userId }) => userId));
        for (const osuId of deadlines.keys()) {
            if (!presentIds.has(osuId)) deadlines.delete(osuId);
        }
        const guests = room.users.filter(
            ({ userId }) =>
                userId !== this.selfOsuId &&
                userId !== match.externalRoomOwnerOsuId &&
                !match.playerIds.includes(userId)
        );
        let waiting = false;
        for (const user of guests) {
            const next = this.adjustSpectator({
                user,
                match,
                slots,
                deadlines
            });
            if (next.type === 'kick' || next.type === 'move') return next;
            waiting ||= next.type === 'waiting';
        }
        if (
            !waiting &&
            this.hasDisallowedAbsentSpectatorSlot({ match, room, presentIds })
        ) {
            if (
                room.state.name !== 'Open' ||
                this.hasPendingStart(room.id) ||
                room.users.some(({ status }) => status === 'playing')
            )
                return { type: 'waiting' };
            return { type: 'clear-absent-slots' };
        }
        return { type: waiting ? 'waiting' : 'unchanged' };
    }

    private clearAbsentSpectatorSlots = async (
        match: MatchSpectatorSync,
        deadlines: Map<number, number>
    ): Promise<'waiting' | 'updated'> => {
        const { roomId } = match;
        try {
            await this.hub.invokeGuarded(
                {
                    method: 'SetLockState',
                    arguments_: [roomId, { locked: false }],
                    prepare: match.beforeDispatch
                },
                () => {
                    const current = this.peekSnapshot(roomId);
                    if (
                        current?.state.name !== 'Open' ||
                        this.hasPendingStart(roomId)
                    )
                        throw new StartNotSentError();
                    this.assertSpectatorRoom(match, current);
                    const next = this.spectatorAdjustment({
                        match,
                        room: current,
                        deadlines
                    });
                    if (next.type !== 'clear-absent-slots')
                        throw new StartNotSentError();
                }
            );
        } catch (error) {
            if (error instanceof StartNotSentError) return 'waiting';
            throw error;
        }
        let primaryError: unknown;
        try {
            await this.waitForEvidence({
                roomId,
                predicate: (current) => current.state.locked === false,
                message:
                    'Сервер не подтвердил разблокировку мест для очистки слотов зрителей.'
            });
        } catch (error) {
            primaryError = error;
        }
        try {
            await this.invoke('SetLockState', roomId, { locked: true });
            await this.waitForEvidence({
                roomId,
                predicate: (current) => current.state.locked === true,
                message:
                    'Сервер не подтвердил повторную блокировку мест после очистки слотов зрителей.'
            });
        } catch (relockError) {
            if (primaryError !== undefined) throw primaryError;
            throw relockError;
        }
        if (primaryError !== undefined) throw primaryError;
        return 'updated';
    };

    private adjustMatchSpectators = async (
        match: MatchSpectatorSync
    ): Promise<'unchanged' | 'waiting' | 'updated'> => {
        const { roomId } = match;
        const room = await this.readEvidence(roomId);
        this.assertSpectatorRoom(match, room);
        const deadlines =
            this.spectatorGrace.get(roomId) ?? new Map<number, number>();
        this.spectatorGrace.set(roomId, deadlines);
        const adjustment = this.spectatorAdjustment({ match, room, deadlines });
        if (adjustment.type === 'clear-absent-slots')
            return this.clearAbsentSpectatorSlots(match, deadlines);
        if (adjustment.type !== 'kick' && adjustment.type !== 'move')
            return adjustment.type;
        if (room.state.name !== 'Open') return 'waiting';
        const { osuId } = adjustment;
        const command =
            adjustment.type === 'kick'
                ? { method: 'KickPlayer', arguments_: [roomId, osuId] }
                : {
                      method: 'MoveUser',
                      arguments_: [
                          roomId,
                          { user_id: osuId, slot: adjustment.slot }
                      ]
                  };
        try {
            await this.hub.invokeGuarded(
                { ...command, prepare: match.beforeDispatch },
                () => {
                    const current = this.peekSnapshot(roomId);
                    if (current?.state.name !== 'Open')
                        throw new StartNotSentError();
                    this.assertSpectatorRoom(match, current);
                    const next = this.spectatorAdjustment({
                        match,
                        room: current,
                        deadlines
                    });
                    if (
                        (next.type !== 'kick' && next.type !== 'move') ||
                        next.type !== adjustment.type ||
                        next.osuId !== osuId ||
                        (next.type === 'move' &&
                            adjustment.type === 'move' &&
                            next.slot !== adjustment.slot)
                    )
                        throw new StartNotSentError();
                }
            );
        } catch (error) {
            if (error instanceof StartNotSentError) return 'waiting';
            throw error;
        }
        await this.waitForEvidence({
            roomId,
            predicate: (current) =>
                adjustment.type === 'kick'
                    ? !current.users.some(({ userId }) => userId === osuId) &&
                      (current.state.locked === true ||
                          !current.state.slots?.includes(osuId))
                    : current.state.slots?.[adjustment.slot] === osuId,
            message: 'Сервер не подтвердил исправление мест для зрителей.'
        });
        return 'updated';
    };

    private syncMatchSpectators = async (match: MatchSpectatorSync) => {
        const { roomId } = match;
        if (this.spectatorSyncPending.has(roomId)) return 'waiting' as const;
        this.spectatorSyncPending.add(roomId);
        try {
            return await this.adjustMatchSpectators(match);
        } finally {
            this.spectatorSyncPending.delete(roomId);
        }
    };

    private async prepareMatchSpectators(
        match: TransportMatch,
        roomId: number
    ) {
        if (match.allowedStreamerOsuIds === undefined) return;
        const context = {
            ...match,
            matchId: match.id,
            roomId,
            playerIds: match.players.map((player) => player.osuId),
            allowedStreamerOsuIds: match.allowedStreamerOsuIds
        };
        for (let step = 0; step < MAX_ROOM_SEATS; step++) {
            const outcome = await this.syncMatchSpectators(context);
            if (outcome === 'unchanged') return;
            if (outcome === 'waiting') break;
        }
        throw new StartNotSentError('Ожидаем подтверждение мест зрителей.');
    }

    private async growSpectatorRoom(target: SpectatorInviteTarget) {
        if (target.allowedStreamerOsuIds === undefined) return;
        const { roomId } = target;
        const room = await this.readEvidence(roomId);
        this.assertSpectatorRoom(target, room);
        const slots = room.state.slots;
        if (!slots) return;
        const layout = roomSeatLayout(target);
        const capacity = getRoomSeatCount(layout);
        const spectatorSlots = slots.slice(spectatorSlotOffset(layout));
        const hasSeat = spectatorSlots.some(
            (slot) => slot === null || slot === target.osuId
        );
        if (
            slots.length >= capacity ||
            (!this.canChangeRoomSeats(room, slots.length) && hasSeat)
        )
            return;
        await this.changeRoomSeats({
            roomId,
            expectedSlots: slots.length,
            capacity,
            prepare: target.beforeDispatch,
            beforeInvoke: () =>
                this.validateSpectatorInvite(target, { needOpenSeat: false })
        });
        await this.waitForEvidence({
            roomId,
            predicate: (current) =>
                (current.state.slots?.length ?? 0) >= capacity,
            message: 'Сервер не подтвердил новые места для зрителей.'
        });
    }

    private validateSpectatorInvite(
        target: SpectatorInviteTarget,
        { needOpenSeat = true }: { needOpenSeat?: boolean } = {}
    ) {
        const { matchId, roomId, osuId, playerIds, ...layout } = target;
        const seatLayout = { ...layout, playerCount: playerIds.length };
        const room = this.peekSnapshot(roomId);
        ensure(
            room &&
                (room.state.name === 'Playing' ||
                    (room.state.name === 'Open' &&
                        !this.hasPendingStart(roomId))),
            'Идёт сверка лобби или обратный отсчёт до начала карты.'
        );
        this.assertSpectatorRoom(target, room);
        const slots = room.state.slots;
        if (needOpenSeat)
            ensure(
                slots &&
                    hasExpectedRoomSeats(slots.length, seatLayout) &&
                    slots
                        .slice(spectatorSlotOffset(seatLayout))
                        .some((slot) => slot === null || slot === osuId),
                'В лобби нет свободного места для стримера.'
            );
        ensure(
            !room.users.some(({ userId }) => userId === osuId),
            'Стример уже находится в лобби.'
        );
        const contestants = this.validateStartRoster(
            {
                ...layout,
                players: playerIds.map((id) => ({ osuId: id }))
            },
            room
        );
        ensure(
            contestants.length === playerIds.length,
            'Текущий игровой состав комнаты не подтверждён.'
        );
        if (room.state.name === 'Open') return;
        const gameplay = room.gameplay;
        ensure(
            contestants.every(
                ({ status }) =>
                    status === 'playing' || status === 'finished_play'
            ) &&
                (!gameplay ||
                    (gameplay.matchId === matchId &&
                        gameplay.playlistId === room.currentPlaylistItemId &&
                        playerIds.every((id) =>
                            gameplay.playedUserIds.includes(id)
                        ))),
            'Текущий игровой состав комнаты не подтверждён.'
        );
    }

    private inviteStreamer = async ({
        beforeDispatch,
        onDispatch,
        ...target
    }: SpectatorInviteTarget & {
        beforeDispatch?: () => Promise<void>;
        onDispatch?: () => void;
    }) => {
        const { roomId, osuId } = target;
        ensure(Number.isSafeInteger(roomId) && roomId > 0, 'Неверная комната.');
        ensure(Number.isSafeInteger(osuId) && osuId > 0, 'Неверный osu! ID.');
        ensure(
            target.allowedStreamerOsuIds?.includes(osuId) ?? true,
            'Стример не назначен на этот матч.'
        );
        await this.growSpectatorRoom({ ...target, beforeDispatch });
        await this.hub.invokeGuarded(
            {
                method: 'InvitePlayer',
                arguments_: [roomId, osuId],
                prepare: beforeDispatch
            },
            () => {
                this.validateSpectatorInvite(target);
                onDispatch?.();
                this.spectatorInvites.add(roomId);
                const gameplay = this.gameplay.get(roomId);
                if (gameplay) gameplay.observeOutsiders = true;
            }
        );
    };

    async unlockSeats(roomId: number) {
        const evidence = await this.readEvidence(roomId);
        if (
            evidence.state.locked === true &&
            evidence.state.name === 'Open' &&
            !evidence.users.some((user) => user.status === 'playing')
        ) {
            await this.invoke('SetLockState', roomId, { locked: false });
            await this.waitForEvidence({
                roomId,
                predicate: (current) => current.state.locked === false,
                message: 'Сервер не подтвердил разблокировку мест.'
            });
        }
    }

    private reattach = async (roomId: number) => {
        const joined = parseRoom(await this.invoke('JoinRoom', roomId), {
            roomId
        });
        this.storeRoom(joined);
        await this.confirmEmptyIdleRoom(joined);
        return this.roomEvidence(this.rooms.get(roomId) ?? joined);
    };

    adapter() {
        const adapter = {
            connected: this.connected,
            generation: this.generation,
            chatConnected: this.chatConnected,
            chatError: this.chatError,
            refereeOsuId: this.refereeOsuId,
            refereeUsername: this.selfUsername,
            connect: () => this.connect(),
            reconnectAfterTokenChange: () => this.reconnectAfterTokenChange(),
            maintain: () => this.maintain(),
            disconnect: () => this.disconnect(),
            listRooms: this.listRooms,
            create: (match: TransportMatch) => this.create(match),
            setup: (match: TransportMatch) => this.setup(match),
            users: (roomId: number) => this.users(roomId),
            apply: (match: TransportMatch) => this.apply(match),
            start: (match: TransportMatch) => this.start(match),
            cancelStart: (
                match: TransportMatch,
                cancellation: StartCancellation
            ) => this.cancelStart(match, cancellation),
            abortForRemake: this.abortForRemake,
            close: (
                roomId: number,
                match?: Pick<
                    TransportMatch,
                    'externalRoomOwnerOsuId' | 'roomName'
                >
            ) => this.close(roomId, match),
            invitePlayer: (roomId: number, osuId: number) =>
                this.invitePlayer(roomId, osuId),
            inviteStreamer: this.inviteStreamer,
            syncMatchSpectators: this.syncMatchSpectators,
            syncSeats: (match: TransportMatch) => this.moveSeats(match),
            syncPlaylist: (match: TransportMatch) => this.syncPlaylist(match),
            unlockSeats: (roomId: number) => this.unlockSeats(roomId),
            snapshot: this.snapshot,
            confirmOpen: this.confirmOpen,
            confirmExternalRoomOpen: this.confirmExternalRoomOpen,
            peekSnapshot: this.peekSnapshot,
            currentEvidence: this.currentEvidence,
            currentGeneration: this.currentGeneration,
            isSpectatorSyncPending: this.isSpectatorSyncPending,
            verifiedForeignRoomIds: this.verifiedForeignRoomIds,
            currentInventory: this.currentInventory,
            inventoryObservedAt: this.inventoryObservedAt,
            currentAbsence: this.currentAbsence,
            reattach: this.reattach,
            history: (roomId: number): Promise<RoomHistory> =>
                this.options.rest.history(roomId),
            results: (input: {
                match: Parameters<LazerRest['results']>[0]['match'];
                playlistId: number;
            }): Promise<LazerScore[]> => this.options.rest.results(input),
            sendMessage: (input: SendRoomMessageInput) =>
                this.sendMessage(input),
            sendPrivateMessage: (input: SendDirectMessageInput) =>
                this.sendPrivateMessage(input),
            hasImmediateMessageSlot: (): boolean =>
                this.messageLimiter.hasImmediateSlot(this.selfOsuId),
            messageRateLimitMetrics: (): OutboundMessageMetrics =>
                this.messageLimiter.metrics(),
            isPrivateMessage: (input: {
                channelId: number;
                senderId: number;
            }) => this.isPrivateMessage(input),
            subscribe: (listener: (event: TransportEvent) => void) => {
                this.listeners.add(listener);
                return () => this.listeners.delete(listener);
            },
            makeRoom: (request: unknown) => this.makeRoom(request),
            joinRoom: (roomId: number) => this.invoke('JoinRoom', roomId),
            closeRoom: (roomId: number) => this.invoke('CloseRoom', roomId),
            changeRoomSettings: (roomId: number, request: unknown) =>
                this.invoke('ChangeRoomSettings', roomId, request),
            editCurrentPlaylistItem: (roomId: number, request: unknown) =>
                this.invoke('EditCurrentPlaylistItem', roomId, request),
            addPlaylistItem: (roomId: number, request: unknown) =>
                this.invoke('AddPlaylistItem', roomId, request),
            editPlaylistItem: (roomId: number, request: unknown) =>
                this.invoke('EditPlaylistItem', roomId, request),
            removePlaylistItem: (roomId: number, request: unknown) =>
                this.invoke('RemovePlaylistItem', roomId, request),
            moveUser: (roomId: number, request: unknown) =>
                this.invoke('MoveUser', roomId, request),
            setLockState: (roomId: number, request: unknown) =>
                this.invoke('SetLockState', roomId, request),
            startMatchProtocol: (roomId: number, request: unknown) =>
                this.invoke('StartMatch', roomId, request)
        };
        return Object.defineProperties(adapter, {
            connected: { get: () => this.connected },
            generation: { get: () => this.generation },
            chatConnected: { get: () => this.chatConnected },
            chatError: { get: () => this.chatError },
            refereeOsuId: { get: () => this.refereeOsuId },
            refereeUsername: { get: () => this.selfUsername }
        });
    }
}

export const createLiveLazer = (options: LiveLazerOptions) =>
    new LiveLazerSession(options).adapter();

export type LiveLazer = ReturnType<typeof createLiveLazer>;
