import {
    type Mod,
    type Mode,
    type PoolMap,
    settingsMismatch
} from '@lazer-mm/domain';

import type { RoomUser } from './transport';

export const readPlayerStatus = (
    status: string | undefined
): RoomUser['status'] | undefined => {
    if (status === 'finished_play' || status === 'spectating') return 'idle';
    return status === 'idle' || status === 'ready' || status === 'playing'
        ? status
        : undefined;
};

export const readPlayerReadiness = ({
    mode,
    map,
    user
}: {
    mode: Mode;
    map: Pick<PoolMap, 'allowedMods'>;
    user: { status?: string; mods?: readonly Mod[] };
}): 'ready' | 'not-ready' | 'unknown' => {
    const status = readPlayerStatus(user.status);
    if (status === undefined) return 'unknown';
    if (status !== 'ready') return 'not-ready';
    // The hub validates allowed acronyms, but does not enforce their settings.
    const constrainedMods = map.allowedMods.filter(
        (mod) => Object.keys(mod.settings ?? {}).length > 0
    );
    if (constrainedMods.length === 0) return 'ready';
    if (user.mods === undefined) return 'unknown';
    const invalid = user.mods.some((actual) => {
        const expected = constrainedMods.find(
            (mod) => mod.acronym === actual.acronym
        );
        return (
            expected !== undefined &&
            settingsMismatch({
                mode,
                actual,
                expected,
                explicitOnly: true,
                generatedSeed: true
            }) !== null
        );
    });
    return invalid ? 'not-ready' : 'ready';
};
