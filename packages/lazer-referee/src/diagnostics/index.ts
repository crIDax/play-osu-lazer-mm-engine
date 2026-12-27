import type { MatchPhase } from '@lazer-mm/domain';

export type DiagnosticErrorType =
    | 'timeout'
    | 'network'
    | 'aborted'
    | 'http'
    | 'invalid-response'
    | 'cache-write'
    | 'unknown';

const ERROR_NAMES = [
    'Error',
    'TypeError',
    'SyntaxError',
    'AbortError',
    'TimeoutError',
    'HttpError',
    'ZodError',
    'DomainError'
] as const;
const NETWORK_CODES = [
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EPIPE'
] as const;
const ERROR_CODES = [
    ...NETWORK_CODES,
    'ETIMEDOUT',
    'EACCES',
    'EPERM',
    'ENOSPC'
] as const;
const NETWORK_CODE_SET = new Set<string>(NETWORK_CODES);
const HUB_STATES = [
    'Disconnected',
    'Connecting',
    'Connected',
    'Disconnecting',
    'Reconnecting'
] as const;
const MIN_HTTP_STATUS = 100;
const MAX_HTTP_STATUS = 599;

export interface DiagnosticFailure {
    errorType: DiagnosticErrorType;
    errorName: (typeof ERROR_NAMES)[number] | 'unknown';
    errorCode?: (typeof ERROR_CODES)[number];
    httpStatus?: number;
}

export type RecoveryDiagnosticOutcome =
    'ignored' | 'not-due' | 'retry' | 'restored' | 'pending' | 'attention';

export interface RuntimeDiagnostic extends Partial<DiagnosticFailure> {
    event:
        | 'osu.oauth.refresh.started'
        | 'osu.oauth.refresh.succeeded'
        | 'osu.oauth.refresh.failed'
        | 'osu.oauth.token.replaced'
        | 'lazer.hub.start.requested'
        | 'lazer.hub.start.succeeded'
        | 'lazer.hub.start.failed'
        | 'lazer.hub.reconnecting'
        | 'lazer.hub.reconnected'
        | 'lazer.hub.closed'
        | 'lazer.hub.stop.requested'
        | 'lazer.hub.retired'
        | 'lazer.inventory.failed'
        | 'lazer.room.close.requested'
        | 'lazer.room.close.acknowledged'
        | 'lazer.room.close.failed'
        | 'lazer.lifecycle.failed'
        | 'lazer.recovery.suspended'
        | 'lazer.recovery.attempt'
        | 'lazer.recovery.outcome'
        | 'lazer.recovery.result'
        | 'lazer.recovery.cancelled';
    stage?:
        | 'request'
        | 'response'
        | 'cache-write'
        | 'start'
        | 'command'
        | 'connection'
        | 'list-rooms'
        | 'validate-inventory'
        | 'join-room'
        | 'validate-room'
        | 'check-generation'
        | 'connect'
        | 'maintain'
        | 'load-matches'
        | 'suspend-chat'
        | 'resume-start-interruption'
        | 'recover-start-interruption'
        | 'reload-matches'
        | 'recover-matches'
        | 'reconcile-result'
        | 'read-result'
        | 'reload-match'
        | 'announce-lobby'
        | 'suspend-room'
        | 'suspend-hub'
        | 'check-proof'
        | 'restore'
        | 'cancel'
        | 'bootstrap';
    generation?: number;
    sessionId?: number;
    hubState?: (typeof HUB_STATES)[number] | 'unknown';
    hubConnected?: boolean;
    chatConnected?: boolean;
    intentional?: boolean;
    durationMs?: number;
    roomId?: number;
    matchId?: string;
    recoveryId?: string;
    phase?: MatchPhase;
    attempt?: number;
    outcome?: RecoveryDiagnosticOutcome | 'failed';
}

export type DiagnosticSink = (event: RuntimeDiagnostic) => void;

export const diagnosticHubState = (
    state?: string
): NonNullable<RuntimeDiagnostic['hubState']> =>
    HUB_STATES.find((candidate) => candidate === state) ?? 'unknown';

export const diagnosticDuration = (startedAt: number) =>
    Math.max(0, Math.round(performance.now() - startedAt));

const diagnosticCode = (
    error: object
): Pick<DiagnosticFailure, 'errorCode'> => {
    const code = 'code' in error ? error.code : undefined;
    const errorCode = ERROR_CODES.find((candidate) => candidate === code);
    if (errorCode !== undefined) return { errorCode };
    const cause = 'cause' in error ? error.cause : undefined;
    if (typeof cause !== 'object' || cause === null) return {};
    const nestedCode = 'code' in cause ? cause.code : undefined;
    const causeCode = ERROR_CODES.find((candidate) => candidate === nestedCode);
    return causeCode === undefined ? {} : { errorCode: causeCode };
};

export const diagnosticError = (
    error: unknown,
    fallback: DiagnosticErrorType = 'unknown'
): DiagnosticFailure => {
    const details = typeof error === 'object' && error !== null ? error : {};
    const errorName =
        ERROR_NAMES.find(
            (candidate) => 'name' in details && details.name === candidate
        ) ?? 'unknown';
    let status: unknown;
    if ('statusCode' in details) status = details.statusCode;
    else if ('status' in details) status = details.status;
    const httpStatus =
        typeof status === 'number' &&
        Number.isSafeInteger(status) &&
        status >= MIN_HTTP_STATUS &&
        status <= MAX_HTTP_STATUS
            ? status
            : undefined;
    const code = 'code' in details ? details.code : undefined;
    let errorType = fallback;
    if (httpStatus !== undefined) errorType = 'http';
    else if (errorName === 'TimeoutError' || code === 'ETIMEDOUT')
        errorType = 'timeout';
    else if (errorName === 'AbortError') errorType = 'aborted';
    else if (errorName === 'ZodError' || errorName === 'SyntaxError')
        errorType = 'invalid-response';
    else if (typeof code === 'string' && NETWORK_CODE_SET.has(code))
        errorType = 'network';
    return {
        errorType,
        errorName,
        ...diagnosticCode(details),
        ...(httpStatus === undefined ? {} : { httpStatus })
    };
};

// Observers are best effort: logging failure must not change referee outcomes.
export const emitDiagnostic = (
    sink: DiagnosticSink | undefined,
    event: RuntimeDiagnostic
) => {
    try {
        sink?.(event);
    } catch {
        process.emitWarning('Runtime diagnostic observer failed.', {
            code: 'RUNTIME_DIAGNOSTIC_OBSERVER_FAILED'
        });
    }
};
