import { z } from 'zod';

// osu! GET /beatmaps?ids[]=... accepts at most 50 ids per request.
export const METADATA_COUNT = 'Нужно от 1 до 50 карт.';

// osu! POST /beatmaps/:id/attributes; the star rating must be a number.
export const beatmapAttributesSchema = z.looseObject({
    star_rating: z.number()
});

export type BeatmapAttributes = z.infer<typeof beatmapAttributesSchema>;
