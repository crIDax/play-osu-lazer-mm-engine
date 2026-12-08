// Reproducible local dry-run of the osu!lazer referee transport and
// per-sender outbound message limiter. Requires no .env, no tokens,
// and no external services.
import { offlinePool } from '@lazer-mm/domain/testing';
import {
    type TransportMatch,
    createFakeLazer,
    createOsuMessageLimiter,
    planPlaylist
} from '@lazer-mm/lazer-referee';

const PLAYER_A_OSU_ID = 1001;
const PLAYER_B_OSU_ID = 1002;
const REFEREE_OSU_ID = 9999;

const log = (line: string) => {
    process.stdout.write(`${line}\n`);
};

const main = async () => {
    const pool = offlinePool('osu');
    const firstMap = pool.maps[0];
    if (!firstMap) {
        throw new Error('Offline pool fixture has no maps.');
    }

    const transport = createFakeLazer();
    const match: TransportMatch = {
        id: 'dry-run-match-1',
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

    log('1. Planning initial playlist from osu! pool...');
    const planned = planPlaylist(match);
    log(`   Planned ${String(planned.length)} playlist item(s).`);

    log('2. Creating in-memory osu!lazer multiplayer room...');
    const roomId = await transport.create(match);
    match.roomId = roomId;
    await transport.setup(match);
    await transport.invitePlayer(roomId, PLAYER_A_OSU_ID);
    await transport.invitePlayer(roomId, PLAYER_B_OSU_ID);
    log(`   Room #${String(roomId)} created, configured, and players invited.`);

    log('3. Applying pick and running per-sender outbound message limiter...');
    const playlistId = await transport.apply(match);
    match.playlistId = playlistId;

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
        `   Sent ${String(metrics.sent)} message(s), delayed ${String(metrics.delayed)}, skipped ${String(metrics.skipped)}.`
    );
    for (const message of sent) {
        log(`   -> ${message}`);
    }

    log('4. Closing room cleanly...');
    await transport.close(roomId, match);
    log('Dry-run complete.');
};

await main();
