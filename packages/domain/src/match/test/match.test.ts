import { describe, expect, it } from 'vitest';

import {
    MATCH_OUTCOMES,
    MATCH_PHASES,
    matchOutcomeSchema,
    matchPhaseSchema
} from '../match';

// Spelled out by hand: Postgres enum types are generated from these lists,
// so an edit here needs a migration (docs/ai/data-layer.md).
describe('MATCH_PHASES', () => {
    it('lists the legacy phases in lifecycle order', () => {
        expect(MATCH_PHASES).toEqual([
            'confirm',
            'creating',
            'joining',
            'ban',
            'pick',
            'applying',
            'ready',
            'starting',
            'playing',
            'closing',
            'closed',
            'cancelled',
            'attention'
        ]);
    });

    it.each(['finished', 'Playing', ''])('rejects %j', (value) => {
        expect(matchPhaseSchema.safeParse(value).success).toBe(false);
    });
});

describe('MATCH_OUTCOMES', () => {
    it('lists how a match can end', () => {
        expect(MATCH_OUTCOMES).toEqual(['completed', 'forfeit', 'cancelled']);
    });

    it.each(['draw', 'Forfeit', ''])('rejects %j', (value) => {
        expect(matchOutcomeSchema.safeParse(value).success).toBe(false);
    });
});
