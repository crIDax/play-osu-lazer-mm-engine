import {
    type BeatmapMetadata,
    type MapStats,
    coverUrl,
    ensure
} from '@lazer-mm/domain';

import type { OsuBeatmap } from './client';

// osu! mode_int of mania: its CS is the key count.
const MANIA_RULESET = 3;

const isCount = (value: number | null | undefined): value is number =>
    Number.isFinite(value);

// legacy: the sum only when osu! sent all three counts.
const objectCount = (answer: OsuBeatmap): number | null => {
    const counts = [
        answer.count_circles,
        answer.count_sliders,
        answer.count_spinners
    ];
    if (!counts.every(isCount)) {
        return null;
    }
    let total = 0;
    for (const count of counts) {
        total += count;
    }

    return total;
};

// The difficulty's owners, else the set's creator.
const mapperOf = (answer: OsuBeatmap): string | undefined => {
    const owners = (answer.owners ?? [])
        .flatMap((owner) => (owner.username ? [owner.username] : []))
        .join(', ');

    return owners || (answer.beatmapset?.creator ?? undefined);
};

const statsOf = (answer: OsuBeatmap): MapStats => ({
    bpm: answer.bpm,
    cs: answer.cs,
    ar: answer.ar,
    od: answer.accuracy,
    hp: answer.drain,
    hitLength: answer.hit_length,
    totalLength: answer.total_length,
    objects: objectCount(answer),
    circles: answer.count_circles,
    sliders: answer.count_sliders,
    spinners: answer.count_spinners,
    maxCombo: answer.max_combo
});

// legacy/editor/model.js metadataFromApi. Covers pass through coverUrl:
// only assets.ppy.sh reaches the editor and the site.
export const metadataFromApi = (
    answer: OsuBeatmap,
    now: Date
): BeatmapMetadata => {
    const set = answer.beatmapset;
    ensure(
        set?.availability?.download_disabled !== true,
        `osu! downloads are disabled for beatmap ${answer.id}.`
    );
    const covers = set?.covers ?? {};

    return {
        beatmapId: answer.id,
        checksum: answer.checksum ?? null,
        nativeRuleset: answer.mode_int,
        keys:
            answer.mode_int === MANIA_RULESET
                ? (answer.cs ?? undefined)
                : undefined,
        beatmapsetId: answer.beatmapset_id ?? set?.id ?? undefined,
        artist: set?.artist ?? undefined,
        songTitle: set?.title ?? undefined,
        version: answer.version,
        mapper: mapperOf(answer),
        status: answer.status ?? set?.status ?? undefined,
        title: `${set?.artist ?? ''} — ${set?.title ?? ''} [${answer.version}]`,
        starRatingNM: answer.difficulty_rating,
        lengthSeconds: answer.total_length,
        thumbnailUrl: coverUrl(covers['list@2x'] ?? covers.list),
        coverUrl: coverUrl(covers['cover@2x'] ?? covers.cover),
        stats: statsOf(answer),
        verifiedAt: now.toISOString()
    };
};
