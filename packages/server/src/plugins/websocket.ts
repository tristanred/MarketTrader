import type { FastifyInstance, FastifyRequest } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import { handleWsProtocols } from '../ws/subprotocol.js';

/**
 * True for an error `ws` raised about the peer's own frames: one over
 * `maxPayload`, bad UTF-8, a bad opcode. Each carries one of the `WS_ERR_*`
 * codes `ws` documents, and `ws` has sent its close frame before emitting it.
 */
function isPeerProtocolError(error: Error): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return typeof code === 'string' && code.startsWith('WS_ERR_');
}

/**
 * The plugin's `errorHandler`, which it calls for two unrelated things: a route
 * handler that failed, and every `error` a socket emits. A failed handler is
 * logged and its socket terminated; a peer's protocol error is left to `ws`.
 */
function handleSocketError(
  this: FastifyInstance,
  error: Error,
  socket: WebSocket,
  request: FastifyRequest,
): void {
  if (isPeerProtocolError(error)) {
    // ws has already answered with its own close code (1009 for a frame over
    // maxPayload) and armed its close timer. Terminating here destroys the
    // socket under that frame, so the peer reads 1006. Not an error-level log
    // either: the peer chooses how many of these there are.
    request.log.debug({ err: error }, 'websocket peer sent a frame ws refused');
    return;
  }
  request.log.error({ err: error }, 'websocket route handler failed');
  socket.terminate();
}

/**
 * Registers `@fastify/websocket`. Must come before every route — the plugin
 * wraps route definitions as they are declared.
 *
 * `maxPayload` replaces ws's 100 MiB default: `subscribe` is the only frame a
 * client may send, and an unbounded one lets a single peer materialise the
 * whole buffer as a JS string on a one-process deployment.
 */
export async function registerWebsocket(app: FastifyInstance): Promise<void> {
  await app.register(fastifyWebsocket, {
    options: { maxPayload: 16 * 1024, handleProtocols: handleWsProtocols },
    errorHandler: handleSocketError,
  });
}
