import { describe, expect, it } from 'vitest';

import { readPlayerReadiness, readPlayerStatus } from '../player-readiness';

const mirrorMap = {
    allowedMods: [{ acronym: 'MR', settings: { reflection: 'Both' } }]
};

describe('readPlayerReadiness', () => {
    it('does not count default Mirror as Ready for a map allowing only Mirror Both', () => {
        expect(
            readPlayerReadiness({
                mode: 'osu',
                map: mirrorMap,
                user: { status: 'ready', mods: [{ acronym: 'MR' }] }
            })
        ).toBe('not-ready');
    });

    it.each(['Both', 2, '2'])(
        'counts native Ready with the allowed Mirror Both encoding %s',
        (reflection) => {
            expect(
                readPlayerReadiness({
                    mode: 'osu',
                    map: mirrorMap,
                    user: {
                        status: 'ready',
                        mods: [{ acronym: 'MR', settings: { reflection } }]
                    }
                })
            ).toBe('ready');
        }
    );

    it.each(['Horizontal', 'Vertical', 0, 1])(
        'does not count a different explicit Mirror reflection %s',
        (reflection) => {
            expect(
                readPlayerReadiness({
                    mode: 'osu',
                    map: mirrorMap,
                    user: {
                        status: 'ready',
                        mods: [{ acronym: 'MR', settings: { reflection } }]
                    }
                })
            ).toBe('not-ready');
        }
    );

    it('distinguishes unavailable selection evidence from an explicitly empty selection', () => {
        expect(
            readPlayerReadiness({
                mode: 'osu',
                map: mirrorMap,
                user: { status: 'ready' }
            })
        ).toBe('unknown');
        expect(
            readPlayerReadiness({
                mode: 'osu',
                map: mirrorMap,
                user: { status: 'ready', mods: [] }
            })
        ).toBe('ready');
    });

    it.each([
        { allowedMods: [] },
        { allowedMods: [{ acronym: 'HD' }] },
        { allowedMods: [{ acronym: 'MR', settings: {} }] }
    ])(
        'keeps native Ready sufficient when optional settings are unconstrained: $allowedMods',
        ({ allowedMods }) => {
            expect(
                readPlayerReadiness({
                    mode: 'osu',
                    map: { allowedMods },
                    user: { status: 'ready' }
                })
            ).toBe('ready');
        }
    );

    it.each(['Horizontal', 'Vertical', 'Both', 0, 1, 2])(
        'accepts optional Mirror selection %s when reflection is unconstrained',
        (reflection) => {
            expect(
                readPlayerReadiness({
                    mode: 'osu',
                    map: { allowedMods: [{ acronym: 'MR' }] },
                    user: {
                        status: 'ready',
                        mods: [{ acronym: 'MR', settings: { reflection } }]
                    }
                })
            ).toBe('ready');
        }
    );

    it('does not require required mods in the user optional selection', () => {
        const map = {
            ...mirrorMap,
            requiredMods: [{ acronym: 'HD' }]
        };
        expect(
            readPlayerReadiness({
                mode: 'osu',
                map,
                user: { status: 'ready', mods: [] }
            })
        ).toBe('ready');
    });

    it('compares only explicit optional settings using the shared wire normalization', () => {
        const map = {
            allowedMods: [
                { acronym: 'DT', settings: { speed_change: 1.2 } },
                { acronym: 'HD' }
            ]
        };
        expect(
            readPlayerReadiness({
                mode: 'osu',
                map,
                user: {
                    status: 'ready',
                    mods: [
                        {
                            acronym: 'DT',
                            settings: {
                                speed_change: '1.2',
                                adjust_pitch: true
                            }
                        },
                        {
                            acronym: 'HD',
                            settings: { only_fade_approach_circles: true }
                        }
                    ]
                }
            })
        ).toBe('ready');
        expect(
            readPlayerReadiness({
                mode: 'osu',
                map,
                user: { status: 'ready', mods: [{ acronym: 'DT' }] }
            })
        ).toBe('not-ready');
    });

    it('accepts omitted settings when the explicit pool value is the real mod default', () => {
        expect(
            readPlayerReadiness({
                mode: 'osu',
                map: {
                    allowedMods: [
                        {
                            acronym: 'MR',
                            settings: { reflection: 'Horizontal' }
                        }
                    ]
                },
                user: { status: 'ready', mods: [{ acronym: 'MR' }] }
            })
        ).toBe('ready');
    });

    it.each(['idle', 'playing', 'finished_play', 'spectating'])(
        'does not count native status %s as Ready even without mod evidence',
        (status) => {
            expect(
                readPlayerReadiness({
                    mode: 'osu',
                    map: mirrorMap,
                    user: { status }
                })
            ).toBe('not-ready');
        }
    );

    it.each([undefined, 'unrecognised_native_status'])(
        'keeps missing or unknown native status %s unverified',
        (status) => {
            expect(readPlayerStatus(status)).toBeUndefined();
            expect(
                readPlayerReadiness({
                    mode: 'osu',
                    map: mirrorMap,
                    user: { status }
                })
            ).toBe('unknown');
        }
    );
});

describe('readPlayerStatus', () => {
    it.each(['idle', 'ready', 'playing'] as const)(
        'preserves known status %s',
        (status) => {
            expect(readPlayerStatus(status)).toBe(status);
        }
    );

    it.each(['finished_play', 'spectating'])(
        'treats known non-Ready status %s as idle without changing the source',
        (status) => {
            const user = { status };
            expect(readPlayerStatus(user.status)).toBe('idle');
            expect(user.status).toBe(status);
        }
    );
});
