import { describe, expect, it } from 'vitest';

import { DomainError, ensure } from '..';

describe('ensure', () => {
    it('passes a truthy condition', () => {
        expect(() => ensure(1, 'unused')).not.toThrow();
    });

    it('throws DomainError with the message on a falsy condition', () => {
        expect(() => ensure(false, 'Неверный итог BO7.')).toThrow(
            new DomainError('Неверный итог BO7.')
        );
    });

    it('names the error class', () => {
        expect(new DomainError('x').name).toBe('DomainError');
    });
});
