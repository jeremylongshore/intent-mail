import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { safeDiagnostic, safePublicError } from './diagnostics.js';
import { AccessDeniedError } from './access.js';
describe('secret-free diagnostics', () => {
  it('never serializes arbitrary provider messages, headers, causes or response bodies', () => {
    const error = Object.assign(new Error('ACCESS_TOKEN_CANARY'), { cause: new Error('REFRESH_TOKEN_CANARY'),
      config: { headers: { Authorization: 'Bearer ACCESS_TOKEN_CANARY' } }, response: { data: 'PASSWORD_CANARY' } });
    expect(safeDiagnostic(error)).toBe('Operation failed');
    expect(String(safePublicError(error))).toBe('Error: Operation failed');
    expect(JSON.stringify(safePublicError(error))).not.toContain('CANARY');
    expect(safePublicError(error)).not.toHaveProperty('cause');
    expect(safeDiagnostic({ code: 'ACCESS_TOKEN_CANARY' })).toBe('Operation failed');
  });
  it('keeps only allowlisted codes and strips user input from validation errors', () => {
    const error = Object.assign(new Error('SECRET_CANARY'), { code: 'INVALID_CURSOR' });
    expect(safePublicError(error)).toMatchObject({ code: 'INVALID_CURSOR', message: 'Invalid or expired search cursor' });
    const validation = new ZodError([{ code: 'custom', path: ['SECRET_CANARY'], message: 'SECRET_CANARY' }]);
    expect(safePublicError(validation)).toBeInstanceOf(ZodError);
    expect(String(safePublicError(validation))).not.toContain('CANARY');
    const denied = new AccessDeniedError(); expect(safePublicError(denied)).toBe(denied);
  });
});
