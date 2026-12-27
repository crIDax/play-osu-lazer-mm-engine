const MAX_PANIC_REASON_LENGTH = 200;
const PANIC_PREFIX = '!panic';
const INVITE_PATTERN = /^!invite$/i;
const CHOICE_PATTERN = /^!(ban|pick|map)\s+(\S+)$/i;

export const PANIC_REPLY_COOLDOWN_MS = 30_000;

export type LobbyChoiceVerb = 'ban' | 'pick' | 'map';

export type LobbyChatCommand =
    | { type: 'invite' }
    | { type: 'panic'; reason: string | null }
    | { type: 'choice'; code: string; verb?: LobbyChoiceVerb };

export interface PanicCooldownGuard {
    allow(lobbyKey: string, nowMs: number): boolean;
    reset(lobbyKey: string): void;
}

export const createPanicCooldownGuard = (
    cooldownMs = PANIC_REPLY_COOLDOWN_MS
): PanicCooldownGuard => {
    const lastReplyAt = new Map<string, number>();
    return {
        allow: (lobbyKey, nowMs) => {
            for (const [key, timestamp] of lastReplyAt) {
                if (nowMs - timestamp >= cooldownMs) {
                    lastReplyAt.delete(key);
                }
            }
            const previous = lastReplyAt.get(lobbyKey);
            if (previous !== undefined && nowMs - previous < cooldownMs) {
                return false;
            }
            lastReplyAt.set(lobbyKey, nowMs);
            return true;
        },
        reset: (lobbyKey) => {
            lastReplyAt.delete(lobbyKey);
        }
    };
};

const sanitizePanicReason = (raw: string): string | null => {
    const cleaned = raw
        .replaceAll(/[\r\n|]+/g, ' ')
        .replaceAll(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_PANIC_REASON_LENGTH)
        .trim();
    return cleaned.length > 0 ? cleaned : null;
};

const parsePanicCommand = (
    text: string
): { type: 'panic'; reason: string | null } | null => {
    if (text.length < PANIC_PREFIX.length) return null;
    if (text.slice(0, PANIC_PREFIX.length).toLowerCase() !== PANIC_PREFIX)
        return null;
    if (text.length === PANIC_PREFIX.length)
        return { type: 'panic', reason: null };
    const nextChar = text[PANIC_PREFIX.length];
    if (nextChar === undefined || !/\s/.test(nextChar)) return null;
    return {
        type: 'panic',
        reason: sanitizePanicReason(text.slice(PANIC_PREFIX.length + 1))
    };
};

export const isDirectMessageChatCommand = (content: string): boolean =>
    INVITE_PATTERN.test(content.trim());

export const parseLobbyChatCommand = (
    content: string,
    options: { mapCodes?: readonly string[] } = {}
): LobbyChatCommand | null => {
    const text = content.trim();
    if (!text) return null;
    if (INVITE_PATTERN.test(text)) return { type: 'invite' };
    const panic = parsePanicCommand(text);
    if (panic) return panic;
    const explicit = CHOICE_PATTERN.exec(text);
    const explicitVerb = explicit?.[1];
    const explicitCode = explicit?.[2];
    if (explicitVerb && explicitCode) {
        const verb = explicitVerb.toLowerCase() as LobbyChoiceVerb;
        return {
            type: 'choice',
            verb,
            code: explicitCode.toUpperCase()
        };
    }
    const bare = text.toUpperCase();
    if (options.mapCodes?.some((code) => code.toUpperCase() === bare)) {
        return { type: 'choice', code: bare };
    }
    return null;
};
