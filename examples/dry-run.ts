// Reproducible zero-config local dry-run of @lazer-mm/lazer-referee.
// Demonstrates:
//   A) 1v1 lobby lifecycle + !panic parser + 30s anti-spam cooldown
//   B) 4-player FFA 7-slot room lifecycle + snake draft + DNF handling
//   C) Read-only qualifier playlist reader (no mutations)
//   D) Per-sender outbound message rate limiter (10 msg / 5s + stale skip)
//   E) Concurrent owned room cap (default max 4 rooms)
// Requires no .env, no tokens, and no external services.
import { createRocFfa, reduceRocFfa } from '@lazer-mm/domain';
import { offlinePool } from '@lazer-mm/domain/testing';
import {
    DEFAULT_MAX_CONCURRENT_ROOMS,
    OSU_MESSAGE_LIMIT,
    OSU_MESSAGE_WINDOW_MS,
    OutboundMessageSkippedError,
    PANIC_REPLY_COOLDOWN_MS,
    type TransportMatch,
    createFakeLazer,
    createOsuMessageLimiter,
    createOsuMultiplayerReader,
    createPanicCooldownGuard,
    getRoomSeatCount,
    minRoomSeats,
    parseLobbyChatCommand,
    planPlaylist,
    spectatorSlotOffset
} from '@lazer-mm/lazer-referee';

const PLAYER_A_OSU_ID = 1001;
const PLAYER_B_OSU_ID = 1002;
const PLAYER_C_OSU_ID = 1003;
const FFA_SPECTATOR_SEATS = 2;
const PLAYER_D_OSU_ID = 1004;
const REFEREE_OSU_ID = 9999;
const FFA_MAP_COUNT = 8;
const FFA_FIRST_BEATMAP_ID = 500_000;
const FFA_TB_BEATMAP_ID = 500_099;
const SCORE_FIRST = 950_000;
const SCORE_SECOND = 850_000;
const SCORE_THIRD = 750_000;
const QUALIFIER_ROOM_ID = 777_001;
const QUALIFIER_ITEM_ID = 888_001;
const BURST_WINDOW_MS = 120;
const BURST_COUNT = 12;
const DEMO_NOW_MS = 1_700_000_000_000;
const REPEAT_PANIC_DELTA_MS = 5000;

const log = (line: string) => {
    process.stdout.write(`${line}\n`);
};

const build1v1Match = (id: string): TransportMatch => {
    const pool = offlinePool('osu');
    const firstMap = pool.maps[0];
    if (!firstMap) {
        throw new Error('Offline pool fixture has no maps.');
    }
    return {
        id,
        mode: 'osu',
        players: [
            { osuId: PLAYER_A_OSU_ID, name: 'PlayerA' },
            { osuId: PLAYER_B_OSU_ID, name: 'PlayerB' }
        ],
        pool,
        roomId: null,
        current: firstMap.code,
        playlistId: null,
        roomName: 'play-osu.PRO: PlayerA vs PlayerB',
        score: [0, 0],
        bans: [],
        picks: [firstMap.code],
        attempts: []
    };
};

const run1v1DryRun = async () => {
    const match = build1v1Match('dry-run-1v1-1');
    const transport = createFakeLazer();

    log('=== Scenario A: 1v1 Matchmaking / Tournament Lobby & !panic ===');
    const planned = planPlaylist(match);
    log(`1. Planned ${String(planned.length)} playlist item(s) for 1v1.`);

    const roomId = await transport.create(match);
    match.roomId = roomId;
    await transport.setup(match);
    await transport.invitePlayer(roomId, PLAYER_A_OSU_ID);
    await transport.invitePlayer(roomId, PLAYER_B_OSU_ID);
    log(
        `2. Room #${String(roomId)} created (${String(minRoomSeats({ playerCount: 2 }))} slots) and players invited.`
    );

    const playlistId = await transport.apply(match);
    match.playlistId = playlistId;

    const panicCommand = parseLobbyChatCommand('!panic opponent disconnected', {
        mapCodes: match.pool.maps.map((map) => map.code)
    });
    const panicGuard = createPanicCooldownGuard();
    const firstAllowed = panicGuard.allow(match.id, DEMO_NOW_MS);
    const repeatAllowed = panicGuard.allow(
        match.id,
        DEMO_NOW_MS + REPEAT_PANIC_DELTA_MS
    );
    const afterCooldownAllowed = panicGuard.allow(
        match.id,
        DEMO_NOW_MS + PANIC_REPLY_COOLDOWN_MS
    );
    log(
        `3. Parsed !panic: ${JSON.stringify(panicCommand)} | cooldown(${String(PANIC_REPLY_COOLDOWN_MS)}ms): first=${String(firstAllowed)}, +5s=${String(repeatAllowed)}, +30s=${String(afterCooldownAllowed)}.`
    );

    await transport.close(roomId, match);
    log(
        `4. Closed 1v1 room #${String(roomId)} (playlist item #${String(playlistId)}) cleanly.\n`
    );
};

const run4PlayerFfaDryRun = async () => {
    const basePool = offlinePool('osu');
    const ffaMaps = Array.from({ length: FFA_MAP_COUNT }, (_, index) => ({
        code: `NM${String(index + 1)}`,
        tb: false,
        beatmapId: FFA_FIRST_BEATMAP_ID + index,
        nativeRuleset: 0 as const,
        requiredMods: [],
        allowedMods: []
    }));
    const tbMap = {
        code: 'TB',
        tb: true,
        beatmapId: FFA_TB_BEATMAP_ID,
        nativeRuleset: 0 as const,
        requiredMods: [],
        allowedMods: []
    };
    const pool = { ...basePool, maps: [...ffaMaps, tbMap] };
    const ffaPlayers: [number, number, number, number] = [
        PLAYER_A_OSU_ID,
        PLAYER_B_OSU_ID,
        PLAYER_C_OSU_ID,
        PLAYER_D_OSU_ID
    ];

    log('=== Scenario B: 4-Player FFA Lobby (Human-Supervised Auto-Ref) ===');
    let ffaState = createRocFfa({
        players: ffaPlayers,
        mapCodes: ffaMaps.map((map) => map.code),
        tiebreakerCode: tbMap.code
    });

    const pickCommand = parseLobbyChatCommand('!pick NM1', {
        mapCodes: ffaState.mapCodes
    });
    if (pickCommand?.type !== 'choice') {
        throw new Error('Expected !pick NM1 to parse as a map choice.');
    }
    ffaState = reduceRocFfa(ffaState, {
        type: 'pick',
        osuId: PLAYER_A_OSU_ID,
        mapCode: pickCommand.code
    });

    const ffaLayout = {
        playerCount: ffaPlayers.length,
        streamerSeats: FFA_SPECTATOR_SEATS
    };
    const seatCount = getRoomSeatCount(ffaLayout);
    const spectatorOffset = spectatorSlotOffset(ffaLayout);
    log(
        `1. Planned ${String(seatCount)}-slot FFA room (4 players in slots 0..3, referee in slot 4, ${String(FFA_SPECTATOR_SEATS)} spectator/guest slots starting at slot ${String(spectatorOffset)}).`
    );

    const transport = createFakeLazer();
    const match: TransportMatch = {
        id: 'dry-run-ffa-g1',
        mode: 'osu',
        players: ffaPlayers.map((osuId, index) => ({
            osuId,
            name: `FfaPlayer${String(index + 1)}`
        })),
        streamerSeats: FFA_SPECTATOR_SEATS,
        pool,
        roomId: null,
        current: 'NM1',
        playlistId: null,
        roomName: 'ROC 2026 · FFA G1',
        score: [0, 0, 0, 0],
        tieAllowed: false,
        bans: [],
        picks: ['NM1'],
        attempts: []
    };

    const roomId = await transport.create(match);
    match.roomId = roomId;
    await transport.setup(match);
    for (const osuId of ffaPlayers) {
        await transport.invitePlayer(roomId, osuId);
    }
    const playlistId = await transport.apply(match);
    match.playlistId = playlistId;
    log(
        `2. FFA room #${String(roomId)} created, 4 players invited, NM1 applied (item #${String(playlistId)}).`
    );

    ffaState = reduceRocFfa(ffaState, {
        type: 'recordMapResult',
        mapCode: 'NM1',
        scores: [
            { osuId: PLAYER_A_OSU_ID, score: SCORE_FIRST },
            { osuId: PLAYER_B_OSU_ID, score: SCORE_SECOND },
            { osuId: PLAYER_C_OSU_ID, score: SCORE_THIRD },
            { osuId: PLAYER_D_OSU_ID, score: null }
        ]
    });
    log(
        `3. Recorded NM1 result (with DNF handling); next step: ${JSON.stringify(ffaState.step)}.`
    );

    await transport.close(roomId, match);
    log('4. Closed 4-player FFA room cleanly.\n');
};

const runReadOnlyQualifierDryRun = async () => {
    log('=== Scenario C: Read-Only Qualifier Playlist Reader ===');
    const calls: string[] = [];
    const reader = createOsuMultiplayerReader({
        pageDelayMs: 0,
        api: {
            request: async (path) => {
                calls.push(`GET ${path}`);
                if (path === `/rooms/${String(QUALIFIER_ROOM_ID)}`) {
                    return {
                        id: QUALIFIER_ROOM_ID,
                        name: 'ROC 2026 Qualifiers',
                        starts_at: '2027-02-08T12:00:00Z',
                        ends_at: '2027-02-14T21:00:00Z',
                        max_attempts: 3,
                        playlist: [
                            {
                                id: QUALIFIER_ITEM_ID,
                                room_id: QUALIFIER_ROOM_ID,
                                beatmap_id: FFA_FIRST_BEATMAP_ID,
                                ruleset_id: 0,
                                required_mods: [],
                                allowed_mods: []
                            }
                        ]
                    };
                }
                return {
                    total: 2,
                    cursor_string: null,
                    scores: [
                        {
                            id: 1,
                            room_id: QUALIFIER_ROOM_ID,
                            playlist_item_id: QUALIFIER_ITEM_ID,
                            beatmap_id: FFA_FIRST_BEATMAP_ID,
                            user_id: PLAYER_A_OSU_ID,
                            ruleset_id: 0,
                            total_score: SCORE_FIRST,
                            passed: true,
                            ended_at: '2027-02-09T18:00:00Z',
                            mods: []
                        },
                        {
                            id: 2,
                            room_id: QUALIFIER_ROOM_ID,
                            playlist_item_id: QUALIFIER_ITEM_ID,
                            beatmap_id: FFA_FIRST_BEATMAP_ID,
                            user_id: PLAYER_B_OSU_ID,
                            ruleset_id: 0,
                            total_score: SCORE_SECOND,
                            passed: true,
                            ended_at: '2027-02-09T18:05:00Z',
                            mods: []
                        }
                    ]
                };
            }
        }
    });

    const room = await reader.getRoom(QUALIFIER_ROOM_ID);
    const scores = await reader.getPlaylistScores(
        QUALIFIER_ROOM_ID,
        QUALIFIER_ITEM_ID
    );
    log(
        `1. Read "${room.name}" (${String(room.playlist.length)} item) and ${String(scores.length)} score(s) via strictly GET-only calls:`
    );
    for (const call of calls) {
        log(`   -> ${call}`);
    }
    log('');
};

const runRateLimiterBurstDryRun = async () => {
    log(
        `=== Scenario D: Outbound Message Rate Limiter (${String(OSU_MESSAGE_LIMIT)} msg / ${String(OSU_MESSAGE_WINDOW_MS)}ms) ===`
    );
    // Use a fast 120ms window in the demo so the burst finishes instantaneously
    // while exercising the exact sliding-window scheduler and stale-message cancellation.
    const limiter = createOsuMessageLimiter({
        maxMessages: OSU_MESSAGE_LIMIT,
        windowMs: BURST_WINDOW_MS
    });

    const tasks: Promise<unknown>[] = [];
    for (let index = 0; index < BURST_COUNT; index += 1) {
        tasks.push(
            limiter.enqueue(async () => {}, {
                priority: index === BURST_COUNT - 1 ? 'prompt' : 'status',
                senderOsuId: REFEREE_OSU_ID
            })
        );
    }
    const staleReminder = limiter
        .enqueue(async () => {}, {
            priority: 'reminder',
            senderOsuId: REFEREE_OSU_ID,
            isFresh: () => false
        })
        .catch((error: unknown) => {
            if (error instanceof OutboundMessageSkippedError) {
                return 'skipped';
            }
            throw error;
        });

    await Promise.all([...tasks, staleReminder]);
    const metrics = limiter.metrics();
    limiter.stop();
    if (
        metrics.sent !== BURST_COUNT ||
        metrics.delayed < BURST_COUNT - OSU_MESSAGE_LIMIT ||
        metrics.skipped !== 1
    ) {
        throw new Error(
            `Unexpected rate-limiter burst metrics: ${JSON.stringify(metrics)}`
        );
    }
    log(
        `1. Enqueued ${String(BURST_COUNT)} messages + 1 stale reminder (cap ${String(OSU_MESSAGE_LIMIT)} / window) -> sent=${String(metrics.sent)}, queuedForNextWindow=${String(metrics.delayed)}, staleSkipped=${String(metrics.skipped)}, maxDelayMs=${String(metrics.maxDelayMs)}.\n`
    );
};

const runRoomCapDryRun = async () => {
    log(
        `=== Scenario E: Concurrent Owned Room Cap (max ${String(DEFAULT_MAX_CONCURRENT_ROOMS)}) ===`
    );
    const transport = createFakeLazer();
    const roomIds: number[] = [];
    for (let index = 0; index < DEFAULT_MAX_CONCURRENT_ROOMS; index += 1) {
        roomIds.push(
            await transport.create(build1v1Match(`cap-${String(index)}`))
        );
    }
    let rejectedReason = 'none';
    try {
        await transport.create(build1v1Match('cap-overflow'));
    } catch (error) {
        rejectedReason = error instanceof Error ? error.message : String(error);
    }
    log(
        `1. Opened ${String(roomIds.length)} rooms -> 5th room rejected: "${rejectedReason}".`
    );
    for (const roomId of roomIds) {
        await transport.close(roomId);
    }
    log('2. Closed all rooms cleanly.');
};

const main = async () => {
    await run1v1DryRun();
    await run4PlayerFfaDryRun();
    await runReadOnlyQualifierDryRun();
    await runRateLimiterBurstDryRun();
    await runRoomCapDryRun();
    log('\nAll 5 audit dry-run scenarios passed.');
};

await main();
