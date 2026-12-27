import { describe, expect, it } from 'vitest';

import {
    PANIC_REPLY_COOLDOWN_MS,
    createPanicCooldownGuard,
    isDirectMessageChatCommand,
    parseLobbyChatCommand
} from '../chat-commands';

describe('lobby chat command parser', () => {
    it('recognizes !invite in rooms and direct messages', () => {
        expect(isDirectMessageChatCommand('!invite')).toBe(true);
        expect(isDirectMessageChatCommand('  !INVITE  ')).toBe(true);
        expect(isDirectMessageChatCommand('!invite please')).toBe(false);
        expect(isDirectMessageChatCommand('!panic')).toBe(false);
        expect(parseLobbyChatCommand('  !Invite ')).toEqual({
            type: 'invite'
        });
    });

    it('parses !panic with and without a sanitized reason', () => {
        expect(parseLobbyChatCommand('!panic')).toEqual({
            type: 'panic',
            reason: null
        });
        expect(parseLobbyChatCommand('  !PANIC   ')).toEqual({
            type: 'panic',
            reason: null
        });
        expect(
            parseLobbyChatCommand('!panic   opponent   dc\non | map 2  ')
        ).toEqual({
            type: 'panic',
            reason: 'opponent dc on map 2'
        });
        expect(parseLobbyChatCommand('!panicattack')).toBeNull();
    });

    it('caps oversized !panic reasons cleanly', () => {
        const longReason = 'x'.repeat(300);
        const parsed = parseLobbyChatCommand(`!panic ${longReason}`);
        expect(parsed).toEqual({
            type: 'panic',
            reason: 'x'.repeat(200)
        });
    });

    it('parses explicit !ban, !pick, !map and bare valid map codes', () => {
        expect(parseLobbyChatCommand('!ban nm1')).toEqual({
            type: 'choice',
            verb: 'ban',
            code: 'NM1'
        });
        expect(parseLobbyChatCommand('!PICK hd2')).toEqual({
            type: 'choice',
            verb: 'pick',
            code: 'HD2'
        });
        expect(parseLobbyChatCommand('!map dt1')).toEqual({
            type: 'choice',
            verb: 'map',
            code: 'DT1'
        });
        expect(
            parseLobbyChatCommand('nm3', { mapCodes: ['NM1', 'NM3'] })
        ).toEqual({
            type: 'choice',
            code: 'NM3'
        });
        expect(
            parseLobbyChatCommand('hello', { mapCodes: ['NM1', 'NM3'] })
        ).toBeNull();
    });

    it('rate-limits repeated !panic replies per lobby with a 30s anti-spam cooldown', () => {
        const guard = createPanicCooldownGuard();
        expect(guard.allow('match-1', 1000)).toBe(true);
        expect(guard.allow('match-1', 1000 + PANIC_REPLY_COOLDOWN_MS - 1)).toBe(
            false
        );
        expect(guard.allow('match-2', 2000)).toBe(true);
        expect(guard.allow('match-1', 1000 + PANIC_REPLY_COOLDOWN_MS)).toBe(
            true
        );
        guard.reset('match-1');
        expect(guard.allow('match-1', 1000 + PANIC_REPLY_COOLDOWN_MS + 1)).toBe(
            true
        );
    });
});
