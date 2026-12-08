// Injected wherever code needs "now", so tests can pin it.
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();
