import { describe, expect, it, vi } from 'vitest';

import { diagnosticError, diagnosticHubState, emitDiagnostic } from '..';

const SECRET = 'diagnostic-secret-canary';

describe('bounded runtime diagnostics', () => {
    it.each([
        {
            error: new DOMException(SECRET, 'AbortError'),
            errorType: 'aborted',
            errorName: 'AbortError'
        },
        {
            error: new DOMException(SECRET, 'TimeoutError'),
            errorType: 'timeout',
            errorName: 'TimeoutError'
        },
        {
            error: Object.assign(new Error(SECRET), { code: 'ETIMEDOUT' }),
            errorType: 'timeout',
            errorName: 'Error',
            errorCode: 'ETIMEDOUT'
        },
        {
            error: Object.assign(new Error(SECRET), { code: 'ECONNRESET' }),
            errorType: 'network',
            errorName: 'Error',
            errorCode: 'ECONNRESET'
        },
        {
            error: new SyntaxError(SECRET),
            errorType: 'invalid-response',
            errorName: 'SyntaxError'
        },
        {
            error: Object.assign(new Error(SECRET), { name: 'ZodError' }),
            errorType: 'invalid-response',
            errorName: 'ZodError'
        },
        { error: new Error(SECRET), errorType: 'unknown', errorName: 'Error' },
        { error: SECRET, errorType: 'unknown', errorName: 'unknown' }
    ])(
        'classifies $errorName as $errorType',
        ({ error, errorType, errorName, errorCode }) => {
            expect(diagnosticError(error)).toEqual({
                errorType,
                errorName,
                ...(errorCode === undefined ? {} : { errorCode })
            });
            expect(JSON.stringify(diagnosticError(error))).not.toContain(
                SECRET
            );
        }
    );

    it.each([
        { code: 'ECONNRESET', errorType: 'network' },
        { code: 'ECONNREFUSED', errorType: 'network' },
        { code: 'ENOTFOUND', errorType: 'network' },
        { code: 'EAI_AGAIN', errorType: 'network' },
        { code: 'EPIPE', errorType: 'network' },
        { code: 'ETIMEDOUT', errorType: 'timeout' },
        { code: 'EACCES', errorType: 'cache-write' },
        { code: 'EPERM', errorType: 'cache-write' },
        { code: 'ENOSPC', errorType: 'cache-write' }
    ])(
        'selects only the bounded $code from an error or one cause',
        ({ code, errorType }) => {
            const own = Object.assign(new Error(SECRET), {
                code,
                cause: { code: 'ENOSPC', message: SECRET }
            });
            expect(diagnosticError(own, 'cache-write')).toEqual({
                errorType,
                errorName: 'Error',
                errorCode: code
            });
            const nested = new TypeError(SECRET, {
                cause: Object.assign(new Error(SECRET), { code })
            });
            expect(diagnosticError(nested, 'cache-write')).toEqual({
                errorType: 'cache-write',
                errorName: 'TypeError',
                errorCode: code
            });
            expect(JSON.stringify(diagnosticError(nested))).not.toContain(
                SECRET
            );
        }
    );

    it.each([
        { code: SECRET, cause: { code: SECRET, message: SECRET } },
        { cause: { cause: { code: 'ECONNRESET' }, message: SECRET } },
        { cause: SECRET },
        { cause: null }
    ])(
        'discards arbitrary codes and never traverses a deeper cause',
        (details) => {
            expect(
                diagnosticError(Object.assign(new Error(SECRET), details))
            ).toEqual({
                errorType: 'unknown',
                errorName: 'Error'
            });
        }
    );

    it('retains only an allowlisted name and a valid numeric HTTP status', () => {
        const error = Object.assign(
            new Error(`https://osu.ppy.sh/oauth/token?access_token=${SECRET}`),
            {
                name: SECRET,
                statusCode: 401,
                stack: SECRET,
                body: { access_token: SECRET },
                cause: new Error(SECRET)
            }
        );
        expect(diagnosticError(error)).toEqual({
            errorType: 'http',
            errorName: 'unknown',
            httpStatus: 401
        });
        const output = JSON.stringify(diagnosticError(error));
        expect(output).not.toContain(SECRET);
        expect(output).not.toContain('osu.ppy.sh');
    });

    it.each([99, 600, 401.5, Number.NaN, Number.POSITIVE_INFINITY, '401'])(
        'drops an invalid HTTP status %s',
        (status) => {
            expect(diagnosticError({ status })).toEqual({
                errorType: 'unknown',
                errorName: 'unknown'
            });
        }
    );

    it('uses a fixed contextual failure category without serializing the error', () => {
        expect(diagnosticError(new Error(SECRET), 'cache-write')).toEqual({
            errorType: 'cache-write',
            errorName: 'Error'
        });
        expect(diagnosticHubState(SECRET)).toBe('unknown');
        expect(diagnosticHubState('Reconnecting')).toBe('Reconnecting');
    });

    it('keeps a failed observer from changing the operation result', () => {
        const warning = vi
            .spyOn(process, 'emitWarning')
            .mockImplementation(() => {});
        const sink = vi.fn(() => {
            throw new Error(SECRET);
        });
        try {
            expect(() =>
                emitDiagnostic(sink, { event: 'lazer.hub.stop.requested' })
            ).not.toThrow();
            expect(sink).toHaveBeenCalledOnce();
            expect(warning).toHaveBeenCalledWith(
                'Runtime diagnostic observer failed.',
                { code: 'RUNTIME_DIAGNOSTIC_OBSERVER_FAILED' }
            );
            expect(JSON.stringify(warning.mock.calls)).not.toContain(SECRET);
            expect(() =>
                emitDiagnostic(undefined, { event: 'lazer.hub.stop.requested' })
            ).not.toThrow();
            expect(warning).toHaveBeenCalledOnce();
        } finally {
            warning.mockRestore();
        }
    });
});
