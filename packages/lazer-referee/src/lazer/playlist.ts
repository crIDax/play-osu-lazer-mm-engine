import { type Mode, type Pool, ensure } from '@lazer-mm/domain';

type Attempt = { map: string; tie: boolean; playlistId: number };
const MAX_PLAYLIST_ITEMS = 50;
const TIE_SCORE = 3;

type PlaylistInput = {
    mode: Mode;
    pool: Pool;
    current: string | null;
    bans: readonly string[];
    picks: readonly string[];
    score: readonly number[];
    tieAllowed?: boolean;
    attempts: readonly Attempt[];
};

export const planPlaylist = ({
    pool,
    current,
    bans,
    picks,
    score,
    tieAllowed: explicitTieAllowed,
    attempts
}: PlaylistInput) => {
    ensure(
        pool.maps.length <= MAX_PLAYLIST_ITEMS,
        'Плейлист не может содержать больше 50 карт.'
    );
    const tieAllowed =
        explicitTieAllowed ??
        (score.length === 2 &&
            score[0] === TIE_SCORE &&
            score[1] === TIE_SCORE);
    const currentMap = pool.maps.find((map) => map.code === current);
    ensure(!currentMap?.tb || tieAllowed, 'TB разрешён только при 3:3.');
    ensure(
        !current || currentMap?.tb === true || picks.at(-1) === current,
        'Текущая карта не совпадает с последним выбором.'
    );
    const used = new Set(
        attempts.filter((attempt) => !attempt.tie).map((attempt) => attempt.map)
    );
    const picked = new Set(picks.filter((code) => code !== current));
    const remaining = pool.maps.filter(
        (map) =>
            !bans.includes(map.code) &&
            !used.has(map.code) &&
            !picked.has(map.code) &&
            (!map.tb || tieAllowed)
    );
    const selected = current
        ? remaining.find((map) => map.code === current)
        : undefined;
    ensure(
        !current || selected,
        'Текущая карта исключена из оставшегося пула.'
    );
    const desired = [
        ...(selected ? [selected] : []),
        ...remaining.filter((map) => map !== selected && !map.tb),
        ...(tieAllowed
            ? remaining.filter((map) => map !== selected && map.tb)
            : [])
    ];
    ensure(
        desired.length > 0 && desired.length <= MAX_PLAYLIST_ITEMS,
        'Недопустимый размер очереди карт.'
    );
    return desired;
};
