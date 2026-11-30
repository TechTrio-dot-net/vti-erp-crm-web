import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import { sendError } from '../src/server/lib/http';

describe('sendError', () => {
  it('logs the cause stack when a wrapped error has an empty message', () => {
    const rootCause = new Error();
    rootCause.stack = 'DatabaseError\n    at query (db.ts:1:1)';
    const error = new Error('Query failed', { cause: rootCause });
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;

    try {
      sendError(response, error, 'Login failed');

      expect(logError).toHaveBeenCalledWith(
        '[API] Login failed:',
        'DatabaseError\n    at query (db.ts:1:1)'
      );
      expect(response.status).toHaveBeenCalledWith(500);
      expect(response.json).toHaveBeenCalledWith({ message: 'Login failed' });
    } finally {
      logError.mockRestore();
    }
  });
});
