import { describe, expect, it } from 'vitest';
import { ApiError, errorFromBody, messageOf } from '@/lib/api/errors';

describe('errorFromBody', () => {
  it('uses detail when present', () => {
    const e = errorFromBody(404, { detail: 'Not found.' });
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(404);
    expect(e.message).toBe('Not found.');
  });

  it('collects field errors and uses non_field_errors as the message', () => {
    const e = errorFromBody(400, { username: ['Taken.'], non_field_errors: ['Bad login.'], code: 'x' });
    expect(e.field('username')).toBe('Taken.');
    expect(e.field('code')).toBe('x');
    expect(e.message).toBe('Bad login.');
  });

  it('falls back to a status message for empty or non-JSON bodies', () => {
    expect(errorFromBody(429, null).message).toMatch(/Too many/);
    expect(errorFromBody(502, null).message).toBe('The server answered 502.');
    expect(errorFromBody(500, 'Gateway down').message).toBe('Gateway down');
  });
});

describe('messageOf', () => {
  it('explains network failures', () => {
    expect(messageOf(new TypeError('Failed to fetch'))).toMatch(/Cannot reach/);
    expect(messageOf('weird')).toBe('Something went wrong.');
  });
});
