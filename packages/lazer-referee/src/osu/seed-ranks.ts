import { MODES, type Mode } from '@lazer-mm/domain';

import type { OsuClient, OsuUser } from './client';

interface Profile {
    osuId: number;
    // The osu! answer already read for the osu! ladder.
    user: OsuUser;
}

interface SeedRankRead {
    mode: Mode;
    // osu! global rank on that ladder; null when unranked.
    rank: number | null;
}

// One osu! request per ladder; osu reuses the answer already read. Shared
// by verify and the admin link.
export const readSeedRanks = async (
    osu: OsuClient,
    { osuId, user }: Profile
): Promise<SeedRankRead[]> => {
    const seedRanks: SeedRankRead[] = [];
    for (const mode of MODES) {
        const profile = mode === 'osu' ? user : await osu.user(osuId, mode);
        seedRanks.push({ mode, rank: profile.globalRank });
    }

    return seedRanks;
};
