import {
    type Mode,
    type PoolMap,
    RULESET_BY_MODE,
    settingsMismatch
} from '@lazer-mm/domain';

import type { RoomEvidence } from './wire';

export const currentPlaylistItemId = (evidence: RoomEvidence) =>
    evidence.currentPlaylistItemId ??
    evidence.playlist
        .filter((item) => item.was_played === false)
        .toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0))[0]?.id;

export const matchesPlaylistMap = ({
    item,
    map,
    mode
}: {
    item: RoomEvidence['playlist'][number] | undefined;
    map: PoolMap;
    mode: Mode;
}) => {
    const modsMatch = (
        actual: typeof map.requiredMods | undefined,
        expected: typeof map.requiredMods
    ) =>
        actual !== undefined &&
        actual.length === expected.length &&
        expected.every((wanted) =>
            actual.some(
                (received) =>
                    received.acronym === wanted.acronym &&
                    settingsMismatch({
                        mode,
                        actual: received,
                        expected: wanted,
                        generatedSeed: true
                    }) === null
            )
        );

    return (
        item?.beatmap_id === map.beatmapId &&
        item.ruleset_id === RULESET_BY_MODE[mode] &&
        item.freestyle === false &&
        modsMatch(item.required_mods, map.requiredMods) &&
        modsMatch(item.allowed_mods, map.allowedMods)
    );
};
