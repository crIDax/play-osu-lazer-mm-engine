import { ZodError } from 'zod';

import {
    DomainError,
    type Mode,
    type PoolMap,
    RULESET_BY_MODE,
    ensure,
    settingsMismatch
} from '@lazer-mm/domain';

import type { OsuApi } from '../osu';
import type { TransportMatch } from './transport';
import {
    type LazerScore,
    type RoomHistory,
    chatChannelAnswerSchema,
    historyPageSchema,
    lazerScoreSchema,
    refereeSchema,
    restRoomSchema,
    scoreIdentitySchema,
    scoreWireSchema,
    scoresAnswerSchema
} from './wire';

const MAX_HISTORY_PAGES = 20;

export class LazerResultValidationError extends Error {
    override readonly name = 'LazerResultValidationError';
    readonly code = 'LAZER_RESULT_VALIDATION_REJECTED';

    constructor() {
        super('Map results were received but rejected by score validation.');
    }
}

const validateMods = (
    score: LazerScore,
    { map, mode }: { map: PoolMap; mode: Mode }
) => {
    const allowed = [...map.requiredMods, ...map.allowedMods];
    const acronyms = score.mods.map((mod) => mod.acronym);
    ensure(
        new Set(acronyms).size === acronyms.length,
        'Повторяющийся мод в результате.'
    );
    ensure(
        map.requiredMods.every((mod) => acronyms.includes(mod.acronym)),
        'Нет обязательного мода в результате.'
    );
    for (const mod of score.mods) {
        const expected = allowed.find(
            (candidate) => candidate.acronym === mod.acronym
        );
        ensure(expected, 'Неожиданный мод в результате.');
        const mismatch = settingsMismatch({
            mode,
            actual: mod,
            expected,
            explicitOnly: !map.requiredMods.some(
                (required) => required.acronym === mod.acronym
            ),
            generatedSeed: true
        });
        ensure(!mismatch, 'Настройки мода не совпадают.');
    }
};

const readResults = (
    answer: unknown,
    { match, playlistId }: { match: TransportMatch; playlistId: number }
): LazerScore[] => {
    const map = match.pool.maps.find(
        (candidate) => candidate.code === match.current
    );
    ensure(map, 'Не выбрана карта для результатов.');
    const body = scoresAnswerSchema.parse(answer);
    const results: LazerScore[] = [];
    const participants = new Set<number>();
    for (const entry of body.scores) {
        const identity = scoreIdentitySchema.parse(entry);
        if (!match.players.some((player) => player.osuId === identity.user_id))
            continue;
        ensure(
            !participants.has(identity.user_id),
            'Повторяющийся игрок в результатах.'
        );
        participants.add(identity.user_id);
        const wire = scoreWireSchema.parse(entry);
        ensure(
            wire.room_id === undefined || wire.room_id === match.roomId,
            'Результат другой комнаты.'
        );
        ensure(
            wire.playlist_item_id === undefined ||
                wire.playlist_item_id === playlistId,
            'Результат другого playlist.'
        );
        const score = lazerScoreSchema.parse(wire);
        ensure(score.beatmapId === map.beatmapId, 'Результат другой карты.');
        ensure(
            score.rulesetId === RULESET_BY_MODE[match.mode],
            'Результат другого ruleset.'
        );
        validateMods(score, { map, mode: match.mode });
        results.push(score);
    }
    return results;
};

const readChannel = async (api: OsuApi, channelId: number) => {
    const { channel } = chatChannelAnswerSchema.parse(
        await api.request(`/chat/channels/${channelId}`)
    );
    ensure(channel.channel_id === channelId, 'API вернул другой канал чата.');
    return { id: channel.channel_id, type: channel.type, users: channel.users };
};

export const createLazerRest = ({ api }: { api: OsuApi }) => ({
    me: async () => refereeSchema.parse(await api.request('/me')),
    room: async (roomId: number) => {
        const room = restRoomSchema.parse(
            await api.request(`/rooms/${roomId}`)
        );
        ensure(room.id === roomId, 'API вернул другую комнату.');
        return room;
    },
    channel: (channelId: number) => readChannel(api, channelId),
    history: async (roomId: number): Promise<RoomHistory> => {
        const events: RoomHistory['events'] = [];
        let after = 0;
        let lastEventId = 0;
        for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
            const history = historyPageSchema.parse(
                await api.request(
                    `/rooms/${roomId}/events?after=${after}&limit=100`
                )
            );
            ensure(history.room.id === roomId, 'API вернул другую комнату.');
            ensure(history.events.length > 0, 'Неполный журнал комнаты.');
            ensure(
                history.lastEventId >= lastEventId,
                'Повреждена последовательность событий.'
            );
            if (page === 0 && history.firstEventId !== undefined)
                ensure(
                    history.firstEventId === history.events[0]?.id,
                    'Неполный журнал комнаты.'
                );
            for (const event of history.events) {
                ensure(
                    event.id > after && event.id <= history.lastEventId,
                    'Повреждена последовательность событий.'
                );
                after = event.id;
                events.push(event);
            }
            lastEventId = history.lastEventId;
            if (after === lastEventId) return { ...history, events };
        }
        throw new Error(
            'Журнал комнаты слишком велик для автоматической сверки.'
        );
    },
    results: async ({
        match,
        playlistId
    }: {
        match: TransportMatch;
        playlistId: number;
    }) => {
        ensure(
            match.roomId !== null &&
                match.current !== null &&
                match.playlistId === playlistId,
            'Нет текущей комнаты/карты для результатов.'
        );
        const answer = await api.request(
            `/rooms/${match.roomId}/playlist/${playlistId}/scores?limit=100`
        );
        try {
            return readResults(answer, { match, playlistId });
        } catch (error) {
            if (error instanceof DomainError || error instanceof ZodError)
                throw new LazerResultValidationError();
            throw error;
        }
    },
    sendMessage: ({
        channelId,
        message
    }: {
        channelId: number;
        message: string;
    }) =>
        api.request(`/chat/channels/${channelId}/messages`, {
            method: 'POST',
            body: { message, is_action: false }
        }),
    sendPrivateMessage: ({
        osuId,
        message
    }: {
        osuId: number;
        message: string;
    }) =>
        api.request('/chat/new', {
            method: 'POST',
            body: { target_id: osuId, message, is_action: false }
        })
});

export type LazerRest = ReturnType<typeof createLazerRest>;
