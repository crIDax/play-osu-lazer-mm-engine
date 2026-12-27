// Reproducible local dry-run of the osu!lazer referee transport,
// 1v1 + 4-player FFA room lifecycles, !panic emergency handover parser,
// and per-sender outbound message limiter.
// Requires no .env, no tokens, and no external services.
import { createRocFfa, reduceRocFfa } from '@lazer-mm/domain';
import { offlinePool } from '@lazer-mm/domain/testing';
import {
    type TransportMatch,
    createFakeLazer,
    createOsuMessageLimiter,
    minRoomSeats,
    parseLobbyChatCommand,
    planPlaylist,
    spectatorSlotOffset
} from '@lazer-mm/lazer-referee';

const PLAYER_A_OSU_ID = 1001;
const PLAYER_B_OSU_ID = 1002;
const PLAYER_C_OSU_ID = 1003;
const PLAYER_D_OSU_ID = 1004;
const REFEREE_OSU_ID = 9999;
const FFA_MAP_COUNT = 8;
const FFA_FIRST_BEATMAP_ID = 500_000;
const FFA_TB_BEATMAP_ID = 500_099;
const SCORE_FIRST = 950_000;
const SCORE_SECOND = 850_000;
const SCORE_THIRD = 750_000;

const log = (line: string) => {
    process.stdout.write(`${line}\n`);
};

const run1v1DryRun = async () => {
    const pool = offlinePool('osu');
    const firstMap = pool.maps[0];
    if (!firstMap) {
        throw new Error('Offline pool fixture has no maps.');
    }

    const transport = createFakeLazer();
    const match: TransportMatch = {
        id: 'dry-run-1v1-1',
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

    log('=== Scenario A: 1v1 Matchmaking / Tournament Lobby ===');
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
        mapCodes: pool.maps.map((map) => map.code)
    });
    log(
        `3. Parsed emergency handover command: ${JSON.stringify(panicCommand)} (pauses to human referee without aborting active play).`
    );

    const sent: string[] = [];
    const limiter = createOsuMessageLimiter();
    await limiter.enqueue(
        async () => {
            sent.push(
                `Room #${String(roomId)} ready. First pick: ${firstMap.code} (item #${String(playlistId)}).`
            );
        },
        { priority: 'prompt', senderOsuId: REFEREE_OSU_ID }
    );
    const metrics = limiter.metrics();
    limiter.stop();
    log(
        `4. Outbound limiter sent ${String(metrics.sent)} message(s), delayed ${String(metrics.delayed)}, skipped ${String(metrics.skipped)}.`
    );
    for (const message of sent) {
        log(`   -> ${message}`);
    }

    await transport.close(roomId, match);
    log('5. Closed 1v1 room cleanly.\n');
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

    const seatCount = minRoomSeats({ playerCount: ffaPlayers.length });
    const spectatorOffset = spectatorSlotOffset({
        playerCount: ffaPlayers.length
    });
    log(
        `1. Planned ${String(seatCount)}-slot FFA room (4 players in slots 0..3, referee in slot 4, spectator/guest starting at slot ${String(spectatorOffset)}).`
    );

    const transport = createFakeLazer();
    const match: TransportMatch = {
        id: 'dry-run-ffa-g1',
        mode: 'osu',
        players: ffaPlayers.map((osuId, index) => ({
            osuId,
            name: `FfaPlayer${String(index + 1)}`
        })),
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
    log('4. Closed 4-player FFA room cleanly.');
};

const main = async () => {
    await run1v1DryRun();
    await run4PlayerFfaDryRun();
    log('\nDry-run complete.');
};

await main();
