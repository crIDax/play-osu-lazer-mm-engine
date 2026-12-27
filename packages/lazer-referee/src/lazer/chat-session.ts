import WebSocket from 'ws';
import { z } from 'zod';

import type { OsuAuth } from '../osu';
import { isDirectMessageChatCommand } from './chat-commands';
import { type ChatMessage, chatMessageSchema } from './wire';

const ENDPOINT = 'wss://notify.ppy.sh';
const CHAT_RETRY_MS = 10_000;
const PING_MS = 30_000;
const DEAD_AFTER_MS = 60_000;
const CHAT_START = JSON.stringify({ event: 'chat.start' });
const chatPacketSchema = z.object({
    event: z.literal('chat.message.new'),
    data: z.object({ messages: z.array(z.unknown()) })
});
const logoutSchema = z.object({ event: z.literal('logout') });

export type ChatSocket = Pick<
    WebSocket,
    'on' | 'off' | 'send' | 'ping' | 'terminate' | 'close'
> & { readyState: number };
export type SocketFactory = (
    endpoint: string,
    options: { headers: { Authorization: string }; handshakeTimeout: number }
) => ChatSocket;

const readChatPacket = (data: unknown) => {
    let packet: unknown;
    try {
        packet = JSON.parse(
            Buffer.isBuffer(data) ? data.toString() : String(data)
        );
    } catch {
        return { logout: false, messages: [] as ChatMessage[] };
    }
    if (logoutSchema.safeParse(packet).success)
        return { logout: true, messages: [] as ChatMessage[] };
    const parsed = chatPacketSchema.safeParse(packet);
    if (!parsed.success)
        return { logout: false, messages: [] as ChatMessage[] };
    const messages = parsed.data.data.messages
        .map((message) => chatMessageSchema.safeParse(message))
        .filter((message) => message.success)
        .map((message) => message.data)
        .toSorted((a, b) => a.message_id - b.message_id);
    return { logout: false, messages };
};

class ChatSessionOwner {
    private socket: ChatSocket | undefined;
    private generation = 0;
    private nextConnectAt = 0;
    private nextPingAt = 0;
    private lastPongAt = 0;
    private connecting: Promise<boolean> | undefined;
    private stopped = false;
    private requiresLogin = false;
    private lastToken: string | undefined;
    private loggedOutToken: string | undefined;
    private refreshedLoggedOutToken: string | undefined;
    private isConnected = false;
    private error: string | undefined;
    private cleanup: (() => void) | undefined;

    constructor(
        private readonly options: {
            auth: Pick<OsuAuth, 'token'> &
                Partial<Pick<OsuAuth, 'forceRefresh'>>;
            clock: () => Date;
            signal?: AbortSignal;
            socketFactory?: SocketFactory;
            selfId: () => number | undefined;
            roomForChannel: (channelId: number) => number | undefined;
            onMessage: (message: ChatMessage, roomId?: number) => void;
            onLogout: () => void;
            onOffline: (error: string) => void;
        }
    ) {
        options.signal?.addEventListener(
            'abort',
            () => void this.disconnect(),
            {
                once: true
            }
        );
    }

    get connected() {
        return this.isConnected;
    }
    get chatError() {
        return this.error;
    }
    get loggedOut() {
        return this.requiresLogin;
    }

    private now() {
        return this.options.clock().getTime();
    }

    private current(socket: ChatSocket, generation: number) {
        return (
            !this.stopped &&
            this.socket === socket &&
            this.generation === generation
        );
    }

    private listen({
        socket,
        event,
        callback
    }: {
        socket: ChatSocket;
        event: string;
        callback: (...arguments_: never[]) => void;
    }) {
        socket.on(event as never, callback);
        return () => socket.off(event as never, callback);
    }

    private receive(data: unknown, generation: number) {
        if (generation !== this.generation || this.stopped) return;
        const packet = readChatPacket(data);
        if (packet.logout) {
            this.requiresLogin = true;
            this.loggedOutToken = this.lastToken;
            this.isConnected = false;
            this.error = 'Чат osu!: требуется повторный вход';
            this.options.onLogout();
            this.socket?.close();
            return;
        }
        for (const message of packet.messages) {
            if (
                message.sender_id === this.options.selfId() ||
                message.is_action
            )
                continue;
            const roomId = this.options.roomForChannel(message.channel_id);
            if (
                roomId !== undefined ||
                isDirectMessageChatCommand(message.content)
            )
                this.options.onMessage(message, roomId);
        }
    }

    private bind(socket: ChatSocket, generation: number) {
        let started = false;
        const remove = [
            this.listen({
                socket,
                event: 'open',
                callback: (() => {
                    if (!this.current(socket, generation) || started) return;
                    started = true;
                    socket.send(CHAT_START);
                    this.isConnected = true;
                    this.lastPongAt = this.now();
                    this.nextPingAt = this.lastPongAt + PING_MS;
                    this.error = undefined;
                }) as (...arguments_: never[]) => void
            }),
            this.listen({
                socket,
                event: 'pong',
                callback: (() => {
                    if (this.current(socket, generation))
                        this.lastPongAt = this.now();
                }) as (...arguments_: never[]) => void
            }),
            this.listen({
                socket,
                event: 'message',
                callback: ((data: unknown) => {
                    this.receive(data, generation);
                }) as (...arguments_: never[]) => void
            }),
            this.listen({
                socket,
                event: 'error',
                callback: ((error: Error) => {
                    if (!this.current(socket, generation)) return;
                    this.error = error.message;
                    if (
                        /\b401\b|unauthorized/i.test(error.message) &&
                        this.lastToken !== undefined
                    ) {
                        this.requiresLogin = true;
                        this.loggedOutToken = this.lastToken;
                    }
                    socket.terminate();
                }) as (...arguments_: never[]) => void
            }),
            this.listen({
                socket,
                event: 'close',
                callback: (() => {
                    if (!this.current(socket, generation)) return;
                    this.isConnected = false;
                    this.cleanup?.();
                    this.cleanup = undefined;
                    if (!this.stopped && !this.requiresLogin) {
                        this.error ??= 'Соединение чата закрыто';
                        this.options.onOffline(this.error);
                    }
                }) as (...arguments_: never[]) => void
            })
        ];
        this.cleanup = () => {
            for (const removeHandler of remove) removeHandler();
        };
    }

    resetAuthState() {
        this.requiresLogin = false;
        this.loggedOutToken = undefined;
        this.refreshedLoggedOutToken = undefined;
        this.nextConnectAt = 0;
        this.error = undefined;
    }

    private terminateSocket(
        socket: ChatSocket,
        { always = false }: { always?: boolean } = {}
    ) {
        this.cleanup?.();
        this.cleanup = undefined;
        // ws 8.x emits 'error' on nextTick when terminating a CONNECTING socket;
        // attach a no-op sink after cleanup so it never becomes an uncaught exception.
        socket.on('error', () => {});
        if (always || socket.readyState < WebSocket.CLOSING) socket.terminate();
    }

    async reconnect(): Promise<boolean> {
        if (this.stopped || this.options.signal?.aborted) return false;
        this.resetAuthState();
        this.generation++;
        this.isConnected = false;
        const socket = this.socket;
        if (socket) {
            this.terminateSocket(socket);
            this.socket = undefined;
        }
        if (this.connecting) {
            await this.connecting.catch(() => {});
        }
        return this.connect();
    }

    async connect(): Promise<boolean> {
        if (this.stopped || this.options.signal?.aborted || this.connecting)
            return false;
        if (this.now() < this.nextConnectAt) return false;
        this.nextConnectAt = this.now() + CHAT_RETRY_MS;
        const generation = ++this.generation;
        const pending = (async () => {
            let token = await this.options.auth.token();
            if (
                this.stopped ||
                this.options.signal?.aborted ||
                generation !== this.generation
            )
                return false;
            if (
                this.requiresLogin &&
                this.loggedOutToken !== undefined &&
                token === this.loggedOutToken &&
                this.refreshedLoggedOutToken !== this.loggedOutToken &&
                this.options.auth.forceRefresh
            ) {
                const staleToken = this.loggedOutToken;
                token = await this.options.auth.forceRefresh(staleToken);
                this.refreshedLoggedOutToken = staleToken;
                if (
                    this.stopped ||
                    this.options.signal?.aborted ||
                    generation !== this.generation
                )
                    return false;
            }
            if (
                this.requiresLogin &&
                (this.loggedOutToken === undefined ||
                    token === this.loggedOutToken)
            )
                return false;
            this.requiresLogin = false;
            this.loggedOutToken = undefined;
            this.refreshedLoggedOutToken = undefined;
            this.lastToken = token;
            if (this.socket) {
                this.terminateSocket(this.socket);
                this.socket = undefined;
            }
            const socket = this.options.socketFactory
                ? this.options.socketFactory(ENDPOINT, {
                      headers: { Authorization: `Bearer ${token}` },
                      handshakeTimeout: 15_000
                  })
                : (new WebSocket(ENDPOINT, [], {
                      headers: { Authorization: `Bearer ${token}` },
                      handshakeTimeout: 15_000
                  }) as ChatSocket);
            this.socket = socket;
            this.bind(socket, generation);
            return true;
        })();
        this.connecting = pending;
        try {
            return await pending;
        } finally {
            if (this.connecting === pending) this.connecting = undefined;
        }
    }

    async maintain() {
        if (this.stopped || this.options.signal?.aborted) return;
        if (this.socket && this.socket.readyState < WebSocket.CLOSING) {
            if (
                this.isConnected &&
                this.now() - this.lastPongAt >= DEAD_AFTER_MS
            ) {
                this.socket.terminate();
                return;
            }
            if (this.isConnected && this.now() >= this.nextPingAt) {
                this.nextPingAt = this.now() + PING_MS;
                this.socket.ping();
            }
            return;
        }
        try {
            await this.connect();
        } catch (error) {
            this.isConnected = false;
            this.error =
                error instanceof Error
                    ? error.message
                    : 'Соединение чата недоступно';
            this.options.onOffline(this.error);
        }
    }

    async disconnect() {
        if (this.stopped) return;
        this.stopped = true;
        this.generation++;
        this.isConnected = false;
        const socket = this.socket;
        if (socket) this.terminateSocket(socket, { always: true });
        this.socket = undefined;
        await this.connecting?.catch(() => {});
    }
}

export const createChatSession = (
    options: ConstructorParameters<typeof ChatSessionOwner>[0]
) => new ChatSessionOwner(options);

export type ChatSession = ReturnType<typeof createChatSession>;
