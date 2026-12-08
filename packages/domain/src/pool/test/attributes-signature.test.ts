import { describe, expect, it } from 'vitest';

import { attributesSignature } from '../attributes-signature';

describe('attributesSignature', () => {
    it('matches the MVP format stored in pools.json', () => {
        expect(
            attributesSignature({
                mode: 'osu',
                map: { beatmapId: 123, checksum: 'abc' },
                mods: [{ acronym: 'DT', settings: { speed_change: 1.2 } }]
            })
        ).toBe(
            '["osu","123","abc",[{"acronym":"DT","settings":{"speed_change":1.2}}]]'
        );
    });

    it('writes a missing checksum as null', () => {
        expect(
            attributesSignature({
                mode: 'taiko',
                map: { beatmapId: '7' },
                mods: []
            })
        ).toBe('["taiko","7",null,[]]');
    });
});
