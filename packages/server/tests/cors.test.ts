import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestApp } from './helpers/app.js';
import { env } from '../src/env.js';

/**
 * `@fastify/cors` 11 allows only the CORS-safelisted methods (GET, HEAD, POST)
 * unless told otherwise. The API also uses PUT, PATCH and DELETE, so a
 * frontend served from another origin needs each of them allowed in the
 * preflight answer.
 */
describe('CORS preflight', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  function preflight(method: string, origin: string) {
    return app.inject({
      method: 'OPTIONS',
      url: '/games',
      headers: { origin, 'access-control-request-method': method },
    });
  }

  it.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])(
    'allows %s from the configured origin, with credentials',
    async (method) => {
      const response = await preflight(method, env.CORS_ORIGIN);

      expect(response.statusCode).toBe(204);
      expect(response.headers['access-control-allow-origin']).toBe(env.CORS_ORIGIN);
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      const allowed = String(response.headers['access-control-allow-methods']).split(/,\s*/);
      expect(allowed).toContain(method);
    },
  );

  it('names no other origin as allowed', async () => {
    const response = await preflight('DELETE', 'https://elsewhere.example');

    expect(response.headers['access-control-allow-origin']).toBe(env.CORS_ORIGIN);
  });
});
