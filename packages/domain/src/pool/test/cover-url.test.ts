import { describe, expect, it } from 'vitest';

import { coverUrl } from '../cover-url';

describe('coverUrl', () => {
    // legacy/test/editor.test.js:99.
    it('accepts an assets.ppy.sh cover URL and rejects an untrusted host', () => {
        const url = 'https://assets.ppy.sh/beatmaps/123/covers/list@2x.jpg?123';
        expect(coverUrl(url)).toBe(url);
        expect(coverUrl('https://evil.example/image.jpg')).toBeNull();
        expect(coverUrl('javascript:alert(1)')).toBeNull();
    });

    it.each([
        // eslint-disable-next-line sonarjs/no-clear-text-protocols -- rejection case: coverUrl requires https
        'http://assets.ppy.sh/beatmaps/1/covers/list.jpg',
        'https://assets.ppy.sh.evil.example/beatmaps/1/covers/list.jpg',
        'https://assets.ppy.sh/beatmaps/1/covers/../../x.jpg',
        'not a url',
        undefined
    ])('rejects %s', (value) => {
        expect(coverUrl(value)).toBeNull();
    });
});
