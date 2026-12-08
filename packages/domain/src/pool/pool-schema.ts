import { z } from 'zod';

import { modeSchema } from '../mode';
import { type Mod, modSchema } from '../mods';

// Playlist size limit shared by pool editing and validation.
export const MAX_POOL_MAPS = 50;

// archive_pools.source: a tournament pool the editor imports from, or an
// editor's own draft.
export const ARCHIVE_SOURCES = ['archive', 'manual'] as const;

// pool_changes.action
export const POOL_CHANGE_ACTIONS = [
    'added',
    'updated',
    'enabled',
    'disabled',
    'archived',
    'deleted'
] as const;

const nullableNumber = z.number().nullable().optional();

export const mapStatsSchema = z.object({
    bpm: nullableNumber,
    cs: nullableNumber,
    ar: nullableNumber,
    od: nullableNumber,
    hp: nullableNumber,
    hitLength: nullableNumber,
    totalLength: nullableNumber,
    objects: nullableNumber,
    circles: nullableNumber,
    sliders: nullableNumber,
    spinners: nullableNumber,
    maxCombo: nullableNumber
});

export const poolSectionSchema = z.object({
    id: z.string(),
    name: z.string(),
    requiredMods: z.array(modSchema),
    allowedMods: z.array(modSchema)
});

export const poolMapSchema = z.object({
    code: z.string(),
    beatmapId: z.number(),
    tb: z.boolean().optional(),
    section: z.string().optional(),
    sectionId: z.string().optional(),
    inheritMods: z.boolean().optional(),
    requiredMods: z.array(modSchema),
    allowedMods: z.array(modSchema),
    nativeRuleset: z.number().optional(),
    keys: z.number().optional(),
    originalPool: z.string().optional(),
    // Metadata from the osu! API, refreshed by the pool editor.
    checksum: z.string().nullable().optional(),
    beatmapsetId: z.number().optional(),
    title: z.string().optional(),
    artist: z.string().optional(),
    songTitle: z.string().optional(),
    version: z.string().optional(),
    mapper: z.string().optional(),
    status: z.string().optional(),
    starRatingNM: nullableNumber,
    lengthSeconds: nullableNumber,
    thumbnailUrl: z.string().nullable().optional(),
    coverUrl: z.string().nullable().optional(),
    stats: mapStatsSchema.optional(),
    verifiedAt: z.string().optional(),
    // osu! API attributes for the fixed mods; stale once the signature differs.
    calculated: z
        .object({
            signature: z.string(),
            attributes: z.looseObject({ star_rating: z.number().optional() })
        })
        .optional(),
    // Archive import trace; the pool editor shows it as raw JSON.
    sourceRow: z.json().optional(),
    sourceTab: z.json().optional(),
    sourceModsText: z.json().optional(),
    sourceCells: z.json().optional(),
    sourceMap: z.json().optional(),
    sourceSection: z.string().optional(),
    sourceStages: z.string().optional(),
    sourcePlaylist: z.string().optional(),
    sourcePlaylistMods: z.json().optional(),
    sourceMods: z.string().optional(),
    sourceUrl: z.string().optional(),
    sourceRuleset: z.string().optional(),
    convert: z.boolean().nullable().optional(),
    sourceLazerModsText: z.string().optional(),
    sourceModeFromWybin: z.number().int().optional(),
    sourceModBracket: z.string().optional(),
    sourceStageId: z.number().int().optional()
});

// What the osu! API says about one difficulty (legacy/editor/model.js
// metadataFromApi). The server owns these fields: a client draft's values
// are dropped and refilled from osu! before a pool is saved.
export const beatmapMetadataSchema = poolMapSchema.pick({
    beatmapId: true,
    checksum: true,
    nativeRuleset: true,
    keys: true,
    beatmapsetId: true,
    title: true,
    artist: true,
    songTitle: true,
    version: true,
    mapper: true,
    status: true,
    starRatingNM: true,
    lengthSeconds: true,
    thumbnailUrl: true,
    coverUrl: true,
    stats: true,
    verifiedAt: true
});

export const poolSchema = z.object({
    id: z.string(),
    name: z.string(),
    mode: modeSchema,
    maps: z.array(poolMapSchema),
    sections: z.array(poolSectionSchema).optional(),
    enabled: z.boolean().optional(),
    minRating: z.number().optional(),
    maxRating: z.number().optional(),
    source: z.string().optional(),
    notes: z.string().optional(),
    importInfo: z
        .looseObject({
            reviewed: z.boolean().optional(),
            issues: z.array(z.string()).optional(),
            resolvedIssues: z.array(z.string()).optional(),
            year: z.number().optional(),
            tournament: z.string().optional()
        })
        .optional(),
    availabilityError: z.string().optional()
});

// What the pool editor sends: an ID or a link instead of a beatmap ID,
// maps without a code or mods yet, sections without mods.
export const poolDraftSchema = poolSchema.extend({
    maps: z.array(
        poolMapSchema.partial().extend({
            beatmapId: z.union([z.number(), z.string()]).optional()
        })
    ),
    sections: z
        .array(
            poolSectionSchema.partial({ requiredMods: true, allowedMods: true })
        )
        .optional()
});

export type ArchiveSource = (typeof ARCHIVE_SOURCES)[number];
export type PoolChangeAction = (typeof POOL_CHANGE_ACTIONS)[number];
export type MapStats = z.infer<typeof mapStatsSchema>;
export type PoolSection = z.infer<typeof poolSectionSchema>;
export type PoolMap = z.infer<typeof poolMapSchema>;
export type BeatmapMetadata = z.infer<typeof beatmapMetadataSchema>;
export type Pool = z.infer<typeof poolSchema>;
export type PoolDraft = z.infer<typeof poolDraftSchema>;

// editablePool output: every map sits in a section and has both mod lists.
export type EditablePool = Omit<PoolDraft, 'maps' | 'sections'> & {
    maps: (PoolDraft['maps'][number] & {
        sectionId: string;
        requiredMods: Mod[];
        allowedMods: Mod[];
    })[];
    sections: PoolSection[];
};
