import { describe, expect, it, vi } from 'vitest';

import { DomainError, METADATA_COUNT } from '@lazer-mm/domain';

import type { Pace } from '../../pacer';
import { createFakeOsu, fakeBeatmaps } from '../../testing';
import type { OsuClient } from '../client';
import { createPoolMetadata } from '../pool-metadata';

const NOW = new Date('2026-09-29T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const HR = { rulesetId: 0, mods: [{ acronym: 'HR' }] };

const setup = (beatmaps = fakeBeatmaps([100, 101, 102])) => {
    const { osu, fetch } = createFakeOsu({}, beatmaps);
    const time = { now: NOW };
    const metadata = createPoolMetadata({
        osu,
        pace: (call) => call(),
        clock: () => time.now
    });
    const later = (ms: number) => {
        time.now = new Date(NOW.getTime() + ms);
    };

    return { metadata, fetch, later };
};

describe('createPoolMetadata().beatmap', () => {
    it('reuses a map for an hour', async () => {
        const { metadata, fetch, later } = setup();

        await expect(metadata.beatmap(100)).resolves.toMatchObject({
            beatmapId: 100,
            title: 'A — B [Test]',
            verifiedAt: NOW.toISOString()
        });
        later(HOUR_MS - 1);
        await metadata.beatmap(100);

        expect(fetch).toHaveBeenCalledTimes(1);

        later(HOUR_MS);
        await metadata.beatmap(100);

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('hands out copies', async () => {
        const { metadata } = setup();
        const first = await metadata.beatmap(100);
        first.title = 'changed';

        const second = await metadata.beatmap(100);

        expect(second.title).toBe('A — B [Test]');
    });
});

describe('createPoolMetadata().batch', () => {
    it('rejects a blocked download from the real client batch and does not cache it', async () => {
        const { osu, fetch } = createFakeOsu({}, fakeBeatmaps([100, 101]));
        fetch.mockResolvedValueOnce(
            Response.json({
                beatmaps: [
                    {
                        id: 100,
                        mode_int: 0,
                        version: 'Blocked',
                        beatmapset: {
                            availability: { download_disabled: true }
                        }
                    },
                    {
                        id: 101,
                        mode_int: 0,
                        version: 'Available',
                        beatmapset: {
                            availability: { download_disabled: false }
                        }
                    }
                ]
            })
        );
        const metadata = createPoolMetadata({
            osu,
            pace: (call) => call(),
            clock: () => NOW
        });

        await expect(metadata.batch([100, 101])).rejects.toThrow(
            'osu! downloads are disabled for beatmap 100.'
        );
        await expect(metadata.beatmap(100)).resolves.toMatchObject({
            beatmapId: 100
        });
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('fetches only the missing maps, in one call', async () => {
        const { metadata, fetch } = setup();
        await metadata.beatmap(100);

        const maps = await metadata.batch([
            100,
            'https://osu.ppy.sh/b/101',
            102,
            101
        ]);

        expect(maps.map((map) => map.beatmapId)).toEqual([100, 101, 102]);
        expect(fetch).toHaveBeenCalledTimes(2);
        const [url] = fetch.mock.calls[1] ?? [];
        expect(url).toBe(
            'https://osu.ppy.sh/api/v2/beatmaps?ids[]=101&ids[]=102'
        );
    });

    it('leaves out a map osu! does not know', async () => {
        const { metadata } = setup();

        const maps = await metadata.batch([100, 999]);

        expect(maps.map((map) => map.beatmapId)).toEqual([100]);
    });

    it.each([
        ['no maps', []],
        ['51 maps', Array.from({ length: 51 }, (_, index) => 100 + index)]
    ])('refuses %s without asking osu!', async (_case, ids) => {
        const { metadata, fetch } = setup();

        await expect(metadata.batch(ids)).rejects.toThrow(
            new DomainError(METADATA_COUNT)
        );
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe('createPoolMetadata().attributes', () => {
    it('reuses attributes per map and mods for an hour', async () => {
        const { metadata, fetch, later } = setup();

        await expect(metadata.attributes(100, HR)).resolves.toEqual({
            star_rating: 4.12,
            max_combo: 321
        });
        await metadata.attributes(100, HR);

        expect(fetch).toHaveBeenCalledTimes(1);

        await metadata.attributes(100, {
            rulesetId: 0,
            mods: [{ acronym: 'DT' }]
        });

        expect(fetch).toHaveBeenCalledTimes(2);

        later(HOUR_MS);
        await metadata.attributes(100, HR);

        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('refuses attributes without a star rating', async () => {
        const { metadata } = setup(
            fakeBeatmaps([100], { modStarRating: null })
        );

        await expect(metadata.attributes(100, HR)).rejects.toThrow(
            new DomainError('API не вернул сложность карты.')
        );
    });
});

// A caller mutates what it gets (verifyPool does): the cache must not change.
describe('createPoolMetadata cache copies', () => {
    it('keeps a cached map intact when a caller mutates the answer', async () => {
        const { metadata, fetch } = setup();
        await metadata.beatmap(100);
        const cachedHit = await metadata.beatmap(100);
        cachedHit.version = 'changed';

        const again = await metadata.beatmap(100);

        expect(again.version).toBe('Test');
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps cached batch maps intact when a caller mutates the answer', async () => {
        const { metadata, fetch } = setup();
        await metadata.batch([100]);
        const [cachedHit] = await metadata.batch([100]);
        cachedHit!.version = 'changed';

        const [again] = await metadata.batch([100]);

        expect(again?.version).toBe('Test');
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps cached attributes intact when a caller mutates the answer', async () => {
        const { metadata, fetch } = setup();
        await metadata.attributes(100, HR);
        const cachedHit = await metadata.attributes(100, HR);
        cachedHit.star_rating = 1;

        const again = await metadata.attributes(100, HR);

        expect(again.star_rating).toBeCloseTo(4.12);
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

describe('createPoolMetadata pacing', () => {
    it('paces every osu! request: one map, a batch, attributes', async () => {
        const { osu } = createFakeOsu({}, fakeBeatmaps([100, 101]));
        const paced = { calls: 0 };
        const pace: Pace = (call) => {
            paced.calls += 1;

            return call();
        };
        const metadata = createPoolMetadata({
            osu,
            pace,
            clock: () => NOW
        });

        await metadata.beatmap(100);
        expect(paced.calls).toBe(1);
        await metadata.batch([101]);
        expect(paced.calls).toBe(2);
        await metadata.attributes(100, HR);
        expect(paced.calls).toBe(3);
    });
});

// A real client, wrapped so its batch answer can be bent.
const bent = async (
    answerFor: (
        real: OsuClient['beatmaps'],
        missing: readonly number[]
    ) => ReturnType<OsuClient['beatmaps']>
) => {
    const { osu, fetch } = createFakeOsu({}, fakeBeatmaps([100, 101]));
    const beatmaps = vi.fn((ids: readonly number[]) =>
        answerFor(osu.beatmaps, ids)
    );
    const metadata = createPoolMetadata({
        osu: { ...osu, beatmaps },
        pace: (call) => call(),
        clock: () => NOW
    });

    return { metadata, beatmaps, fetch };
};

describe('createPoolMetadata().batch answer guard', () => {
    it('drops an id it did not ask for, and does not cache it', async () => {
        const { metadata, beatmaps } = await bent((real) => real([101]));

        await expect(metadata.batch([100])).resolves.toEqual([]);
        const maps = await metadata.batch([101]);

        // 101 was not cached by the first answer: asked again, not a hit.
        expect(maps.map((map) => map.beatmapId)).toEqual([101]);
        expect(beatmaps).toHaveBeenCalledTimes(2);
        expect(beatmaps).toHaveBeenLastCalledWith([101]);
    });

    it('does not keep a requested id the answer left out', async () => {
        const { metadata, beatmaps } = await bent((real, ids) =>
            real(ids.filter((id) => id !== 101))
        );

        const maps = await metadata.batch([100, 101]);

        expect(maps.map((map) => map.beatmapId)).toEqual([100]);
        await metadata.batch([101]);

        expect(beatmaps).toHaveBeenCalledTimes(2);
    });
});

describe('createPoolMetadata().batch stale map', () => {
    it('does not serve a stale map osu! no longer returns', async () => {
        const { osu } = createFakeOsu({}, fakeBeatmaps([100]));
        const time = { now: NOW };
        const answers: ReturnType<OsuClient['beatmaps']>[] = [
            osu.beatmaps([100]),
            Promise.resolve([])
        ];
        const metadata = createPoolMetadata({
            osu: { ...osu, beatmaps: () => answers.shift()! },
            pace: (call) => call(),
            clock: () => time.now
        });
        await metadata.batch([100]);
        time.now = new Date(NOW.getTime() + HOUR_MS);

        await expect(metadata.batch([100])).resolves.toEqual([]);
    });
});

describe('createPoolMetadata().attributes cache key', () => {
    it('keeps the ruleset apart: the same map and mods are two calls', async () => {
        const { metadata, fetch } = setup();

        await metadata.attributes(100, { rulesetId: 0, mods: [] });
        await metadata.attributes(100, { rulesetId: 1, mods: [] });

        expect(fetch).toHaveBeenCalledTimes(2);
    });
});
