import type { Mode } from '../mode';
import type { Mod } from '../mods';

// legacy/editor/model.js:4 (there: modSignature). beatmapId is optional
// because statValue (Task 7) accepts a Partial<PoolMap>; the resulting
// string matches legacy's `String(map.beatmapId)` either way.
export const attributesSignature = ({
    mode,
    map,
    mods
}: {
    mode: Mode;
    map: { beatmapId?: number | string; checksum?: string | null };
    mods: readonly Mod[];
}): string =>
    JSON.stringify([mode, String(map.beatmapId), map.checksum ?? null, mods]);
