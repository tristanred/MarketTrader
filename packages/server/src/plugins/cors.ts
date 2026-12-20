import type { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { env } from '../env.js';

/**
 * Registers CORS for the one configured frontend origin, with credentials (the
 * refresh cookie). `methods` is every verb the API routes use: the plugin's own
 * default is the CORS-safelisted GET, HEAD and POST, which would refuse the
 * preflight of each PUT, PATCH and DELETE from a frontend on another origin.
 */
export async function registerCors(app: FastifyInstance): Promise<void> {
  await app.register(cors, {
    origin: env.CORS_ORIGIN,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });
}
