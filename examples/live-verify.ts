// Optional live verification CLI for auditors with their own osu! OAuth credentials.
// Automatically loads `.env` from the repository root if present (without overriding shell env).
//
// Usage:
//   1. Read-only qualifier room check (GET-only, zero mutations; works with standard
//      OSU_CLIENT_ID + OSU_CLIENT_SECRET or a user OSU_ACCESS_TOKEN):
//      pnpm live-verify -- --room <roomId>
//
//   2. Opt-in live osu!lazer room smoke test (creates a private 4-slot test room,
//      sends 1 rate-limited chat message inside it, and immediately closes it;
//      requires a referee/bot OSU_ACCESS_TOKEN with `multiplayer.write_manage`):
//      pnpm live-verify -- --create-room --confirm
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { offlinePool } from '@lazer-mm/domain/testing';
import {
    type TransportMatch,
    createLazerRest,
    createLiveLazer,
    createOsuApi,
    createOsuMultiplayerReader,
    systemClock
} from '@lazer-mm/lazer-referee';

const OSU_OAUTH_TOKEN_URL = 'https://osu.ppy.sh/oauth/token';
const DEFAULT_BEATMAP_ID = 75;
const FALLBACK_PLAYER_A = 2;
const FALLBACK_PLAYER_B = 3;

const parseAccessTokenResponse = (payload: unknown): string => {
    if (
        typeof payload === 'object' &&
        payload !== null &&
        'access_token' in payload &&
        typeof payload.access_token === 'string' &&
        payload.access_token.length > 0
    ) {
        return payload.access_token;
    }
    throw new Error(
        'osu! OAuth response did not include a valid access_token.'
    );
};

const log = (line: string) => {
    process.stdout.write(`${line}\n`);
};

const loadDotEnvironmentIfPresent = () => {
    const environmentPath = path.resolve(process.cwd(), '.env');
    if (!existsSync(environmentPath)) return;
    const content = readFileSync(environmentPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const separator = line.indexOf('=');
        if (separator <= 0) continue;
        const key = line.slice(0, separator).trim();
        let value = line.slice(separator + 1).trim();
        if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
        ) {
            value = value.slice(1, -1);
        }
        if (key && process.env[key] === undefined && value.length > 0) {
            process.env[key] = value;
        }
    }
};

const printUsage = () => {
    log(
        [
            'play-osu-lazer-mm-engine live verification CLI',
            '',
            '1. Read-only qualifier playlist verification (GET-only, zero mutations):',
            '   Copy .env.example -> .env and set OSU_CLIENT_ID + OSU_CLIENT_SECRET (or OSU_ACCESS_TOKEN), then run:',
            '   pnpm live-verify -- --room <roomId>',
            '',
            '2. Opt-in live osu!lazer room smoke test (creates & immediately closes 1 test room):',
            '   Requires a referee/bot OSU_ACCESS_TOKEN with `multiplayer.write_manage`:',
            '   pnpm live-verify -- --create-room --confirm',
            '',
            'See .env.example and AUDIT.md for details.'
        ].join('\n')
    );
};

const parseRoomFlag = (arguments_: readonly string[]): number | null => {
    const index = arguments_.indexOf('--room');
    if (index === -1) return null;
    const raw = arguments_[index + 1];
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(
            `Invalid --room value: "${raw ?? ''}". Expected a positive integer.`
        );
    }
    return parsed;
};

const parseBeatmapId = (): number => {
    const raw = process.env['LIVE_VERIFY_BEATMAP_ID'];
    if (!raw) return DEFAULT_BEATMAP_ID;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(
            `Invalid LIVE_VERIFY_BEATMAP_ID: "${raw}". Expected a positive integer.`
        );
    }
    return parsed;
};

const normalizeToken = (raw: string | undefined): string | undefined => {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const stripped = trimmed.replace(/^Bearer\s+/i, '').trim();
    return stripped.length > 0 ? stripped : undefined;
};

const exchangeClientCredentials = async (): Promise<string> => {
    const clientId = process.env['OSU_CLIENT_ID']?.trim();
    const clientSecret = process.env['OSU_CLIENT_SECRET']?.trim();
    if (!clientId || !clientSecret) {
        throw new Error(
            'Set OSU_CLIENT_ID + OSU_CLIENT_SECRET (for read-only --room) or OSU_ACCESS_TOKEN in .env or shell environment. See .env.example.'
        );
    }
    const parsedClientId = Number(clientId);
    if (!Number.isSafeInteger(parsedClientId) || parsedClientId <= 0) {
        throw new Error(
            `Invalid OSU_CLIENT_ID: "${clientId}". Expected a positive integer.`
        );
    }
    const response = await fetch(OSU_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            client_id: parsedClientId,
            client_secret: clientSecret,
            grant_type: 'client_credentials',
            scope: 'public'
        })
    });
    if (!response.ok) {
        throw new Error(
            `osu! client_credentials token exchange failed (HTTP ${String(response.status)}).`
        );
    }
    return parseAccessTokenResponse(await response.json());
};

const resolveReadOnlyToken = async (): Promise<{
    token: string;
    mode: 'user-token' | 'client-credentials';
}> => {
    const explicit = normalizeToken(process.env['OSU_ACCESS_TOKEN']);
    if (explicit) {
        return { token: explicit, mode: 'user-token' };
    }
    return {
        token: await exchangeClientCredentials(),
        mode: 'client-credentials'
    };
};

const readUserAccessToken = (): string => {
    const token = normalizeToken(process.env['OSU_ACCESS_TOKEN']);
    if (!token) {
        throw new Error(
            'OSU_ACCESS_TOKEN is required for --create-room --confirm (with multiplayer.write_manage scope). See .env.example.'
        );
    }
    return token;
};

const runReadOnlyRoomCheck = async (roomId: number) => {
    const { token, mode } = await resolveReadOnlyToken();
    const api = createOsuApi({
        auth: { token: async () => token },
        fetch
    });
    if (mode === 'user-token') {
        const rest = createLazerRest({ api });
        const me = await rest.me();
        log(`Authenticated as ${me.username} (#${String(me.id)})`);
    } else {
        log('Authenticated via OAuth client_credentials (scope: public)');
    }

    const reader = createOsuMultiplayerReader({ api });
    const room = await reader.getRoom(roomId);
    log(
        `Read-only room #${String(room.id)}: "${room.name}" (${String(room.playlist.length)} playlist item(s))`
    );
    const firstItem = room.playlist[0];
    if (firstItem) {
        const scores = await reader.getPlaylistScores(room.id, firstItem.id);
        log(
            `Playlist item #${String(firstItem.id)} (beatmap ${String(firstItem.beatmap_id)}): ${String(scores.length)} score(s) read.`
        );
    }
    log('Read-only verification complete (0 mutations performed).');
};

const runCreateRoomSmoke = async (token: string) => {
    const beatmapId = parseBeatmapId();
    const api = createOsuApi({
        auth: { token: async () => token },
        fetch
    });
    const rest = createLazerRest({ api });
    const live = createLiveLazer({
        auth: { token: async () => token },
        rest,
        clock: systemClock
    });

    let createdRoomId: number | null = null;
    try {
        await live.connect();
        log(
            `Connected to RefereeHub as ${live.refereeUsername ?? 'unknown'} (#${String(live.refereeOsuId ?? 0)}).`
        );

        const basePool = offlinePool('osu');
        const firstMap = basePool.maps[0];
        if (!firstMap) {
            throw new Error('Offline pool fixture has no maps.');
        }
        const match: TransportMatch = {
            id: `live-verify-${String(Date.now())}`,
            mode: 'osu',
            players: [
                { osuId: FALLBACK_PLAYER_A, name: 'AuditSlotA' },
                { osuId: FALLBACK_PLAYER_B, name: 'AuditSlotB' }
            ],
            pool: {
                ...basePool,
                maps: [{ ...firstMap, beatmapId }]
            },
            roomId: null,
            current: firstMap.code,
            playlistId: null,
            roomName: 'play-osu.PRO: Audit Smoke Test',
            score: [0, 0],
            bans: [],
            picks: [firstMap.code],
            attempts: []
        };

        createdRoomId = await live.create(match);
        log(`Created private 4-slot test room #${String(createdRoomId)}.`);

        await live.sendMessage({
            roomId: createdRoomId,
            message:
                '[play-osu.PRO] Audit smoke test message (room closing immediately).',
            priority: 'status'
        });
        const metrics = live.messageRateLimitMetrics();
        log(
            `Sent 1 rate-limited room message (sent=${String(metrics.sent)}, delayed=${String(metrics.delayed)}, rateLimited429=${String(metrics.rateLimited429)}).`
        );
    } finally {
        if (createdRoomId !== null) {
            await live.close(createdRoomId);
            log(`Closed test room #${String(createdRoomId)} cleanly.`);
        }
        await live.disconnect();
    }
};

const main = async () => {
    loadDotEnvironmentIfPresent();
    const arguments_ = process.argv.slice(2);
    if (arguments_.length === 0 || arguments_.includes('--help')) {
        printUsage();
        return;
    }

    const roomId = parseRoomFlag(arguments_);
    const wantsCreateRoom = arguments_.includes('--create-room');
    const confirmed = arguments_.includes('--confirm');

    if (wantsCreateRoom && !confirmed) {
        throw new Error(
            'Refusing to create a live multiplayer room without explicit --confirm flag.'
        );
    }
    if (!wantsCreateRoom && roomId === null) {
        printUsage();
        return;
    }

    if (roomId !== null) {
        await runReadOnlyRoomCheck(roomId);
    }
    if (wantsCreateRoom) {
        await runCreateRoomSmoke(readUserAccessToken());
    }
};

await main();
