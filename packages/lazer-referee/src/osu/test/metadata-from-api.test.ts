import { describe, expect, it } from 'vitest';

import type { OsuBeatmap } from '../client';
import { metadataFromApi } from '../metadata-from-api';

const NOW = new Date('2026-09-29T12:00:00.000Z');
const COVERS = 'https://assets.ppy.sh/beatmaps/1/covers';

// legacy/test/editor.test.js meta().
const MVP: OsuBeatmap = {
    id: 100,
    mode_int: 0,
    cs: 4,
    ar: 9,
    accuracy: 8,
    drain: 6,
    bpm: 180,
    hit_length: 80,
    version: 'Test',
    beatmapset: {
        artist: 'A',
        title: 'B',
        creator: 'Mapper',
        covers: { list: `${COVERS}/list.jpg` }
    },
    difficulty_rating: 3,
    total_length: 90
};

describe('metadataFromApi', () => {
    it('refuses a beatmap whose official download is disabled', () => {
        expect(() =>
            metadataFromApi(
                {
                    ...MVP,
                    beatmapset: {
                        ...MVP.beatmapset,
                        availability: { download_disabled: true }
                    }
                },
                NOW
            )
        ).toThrow('osu! downloads are disabled for beatmap 100.');
    });

    it.each([
        null,
        {},
        { download_disabled: false },
        { download_disabled: null }
    ])(
        'accepts optional availability without an explicit download block: %j',
        (availability) => {
            expect(
                metadataFromApi(
                    { ...MVP, beatmapset: { ...MVP.beatmapset, availability } },
                    NOW
                ).beatmapId
            ).toBe(100);
        }
    );

    it('reads the MVP answer', () => {
        expect(metadataFromApi(MVP, NOW)).toEqual({
            beatmapId: 100,
            checksum: null,
            nativeRuleset: 0,
            artist: 'A',
            songTitle: 'B',
            version: 'Test',
            mapper: 'Mapper',
            title: 'A — B [Test]',
            starRatingNM: 3,
            lengthSeconds: 90,
            thumbnailUrl: `${COVERS}/list.jpg`,
            coverUrl: null,
            stats: {
                bpm: 180,
                cs: 4,
                ar: 9,
                od: 8,
                hp: 6,
                hitLength: 80,
                totalLength: 90,
                objects: null
            },
            verifiedAt: NOW.toISOString()
        });
    });

    it('prefers the owners, @2x covers and the map’s own set id and status', () => {
        const answer: OsuBeatmap = {
            ...MVP,
            checksum: 'abc',
            beatmapset_id: 7,
            status: 'ranked',
            count_circles: 40,
            count_sliders: 10,
            count_spinners: 1,
            max_combo: 70,
            owners: [
                { username: 'One' },
                { username: null },
                { username: 'Two' }
            ],
            beatmapset: {
                ...MVP.beatmapset,
                id: 8,
                status: 'loved',
                covers: {
                    list: `${COVERS}/list.jpg`,
                    'list@2x': `${COVERS}/list@2x.jpg`,
                    cover: `${COVERS}/cover.jpg`,
                    'cover@2x': `${COVERS}/cover@2x.jpg`
                }
            }
        };

        expect(metadataFromApi(answer, NOW)).toMatchObject({
            checksum: 'abc',
            beatmapsetId: 7,
            status: 'ranked',
            mapper: 'One, Two',
            thumbnailUrl: `${COVERS}/list@2x.jpg`,
            coverUrl: `${COVERS}/cover@2x.jpg`,
            stats: {
                objects: 51,
                circles: 40,
                sliders: 10,
                spinners: 1,
                maxCombo: 70
            }
        });
    });

    it('falls back to the set’s id and status', () => {
        const answer: OsuBeatmap = {
            ...MVP,
            beatmapset: { ...MVP.beatmapset, id: 8, status: 'loved' }
        };

        expect(metadataFromApi(answer, NOW)).toMatchObject({
            beatmapsetId: 8,
            status: 'loved'
        });
    });

    it('reads the key count of a mania map from its CS', () => {
        const metadata = metadataFromApi({ ...MVP, mode_int: 3, cs: 7 }, NOW);

        expect(metadata).toMatchObject({ nativeRuleset: 3, keys: 7 });
    });

    it('drops a cover outside assets.ppy.sh', () => {
        const answer: OsuBeatmap = {
            ...MVP,
            beatmapset: {
                ...MVP.beatmapset,
                covers: {
                    list: 'https://evil.example/beatmaps/1/covers/list.jpg'
                }
            }
        };

        expect(metadataFromApi(answer, NOW).thumbnailUrl).toBeNull();
    });

    it('reads an answer without a set', () => {
        const metadata = metadataFromApi(
            { id: 100, mode_int: 0, version: 'Test' },
            NOW
        );

        expect(metadata).toMatchObject({
            title: ' —  [Test]',
            thumbnailUrl: null,
            coverUrl: null
        });
        expect(metadata.mapper).toBeUndefined();
    });
});
