// A broken game rule, with a message for the user (Russian, as in the MVP).
// Services answer DomainError with 4xx; any other error is a bug (5xx).
export class DomainError extends Error {
    override readonly name = 'DomainError';
}

export function ensure(condition: unknown, message: string): asserts condition {
    if (!condition) {
        throw new DomainError(message);
    }
}
