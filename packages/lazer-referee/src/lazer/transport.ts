import type { Mode, Pool, matchAttemptKindSchema } from '@lazer-mm/domain';

export type { RoomEvidence, TransportEvent } from './wire';

export class StartNotSentError extends Error {
    constructor(
        message = 'A player is no longer ready. StartMatch was not sent.'
    ) {
        super(message);
        this.name = 'StartNotSentError';
    }
}

export class StartInterruptedError extends Error {
    constructor() {
        super('Start was interrupted by a player removing Ready.');
        this.name = 'StartInterruptedError';
    }
}

export interface TransportMatch {
    id: string;
    mode: Mode;
    players: readonly { osuId: number; name: string }[];
    activePlayerOsuIds?: readonly number[];
    pool: Pool;
    roomId: number | null;
    externalRoomOwnerOsuId?: number;
    streamerSeats?: number;
    allowedStreamerOsuIds?: readonly number[];
    current: string | null;
    playlistId: number | null;
    roomName: string;
    score: readonly number[];
    tieAllowed?: boolean;
    bans: readonly string[];
    picks: readonly string[];
    attempts: readonly {
        playlistId: number;
        map: string;
        tie: boolean;
        kind?: ReturnType<typeof matchAttemptKindSchema.parse>;
    }[];
    voidedPlaylistIds?: readonly number[];
}

export interface RoomUser {
    userId: number;
    status: 'idle' | 'ready' | 'playing';
}

export interface MatchTransport {
    connected: boolean;
    chatConnected: boolean;
    refereeOsuId?: number;
    listRooms(options?: { fresh?: boolean }): Promise<readonly number[]>;
    create(match: TransportMatch): Promise<number>;
    setup(match: TransportMatch): Promise<void>;
    syncSeats(match: TransportMatch): Promise<void>;
    users(roomId: number): readonly RoomUser[];
    apply(match: TransportMatch): Promise<number>;
    start(match: TransportMatch): Promise<void>;
    close(
        roomId: number,
        match?: Pick<TransportMatch, 'externalRoomOwnerOsuId' | 'roomName'>
    ): Promise<void>;
    invitePlayer(roomId: number, osuId: number): Promise<void>;
}
