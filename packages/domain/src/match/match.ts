import { z } from 'zod';

// legacy/core.js match phases, in lifecycle order.
export const MATCH_PHASES = [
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
] as const;

export const matchPhaseSchema = z.enum(MATCH_PHASES);

export type MatchPhase = z.infer<typeof matchPhaseSchema>;

// How a finished match ended: played out, won by forfeit, or cancelled.
export const MATCH_OUTCOMES = ['completed', 'forfeit', 'cancelled'] as const;

export const matchOutcomeSchema = z.enum(MATCH_OUTCOMES);

export type MatchOutcome = z.infer<typeof matchOutcomeSchema>;

export const CONFIRMATION_BREAK_KINDS = ['decline', 'timeout'] as const;
export const confirmationBreakKindSchema = z.enum(CONFIRMATION_BREAK_KINDS);

export const matchAttemptKindSchema = z.enum([
    'ready-forfeit',
    'absence-forfeit',
    'missing-result-forfeit'
]);
