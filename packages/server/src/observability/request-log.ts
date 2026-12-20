import { LogController, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from 'fastify';

/** The reply as the `res` serializer receives it: Fastify also logs a bare `{ statusCode: 503 }` while closing. */
type LoggedReply = Partial<FastifyReply> & Pick<FastifyReply, 'statusCode'>;

type Defined<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

function defined<T extends Record<string, unknown>>(fields: T): Defined<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Defined<T>;
}

function contentLengthOf(reply: LoggedReply): number | undefined {
  const header = reply.getHeader?.('content-length');
  if (header === undefined) return undefined;
  const length = Number(header);
  return Number.isFinite(length) ? length : undefined;
}

/**
 * What a request and a response look like in any log record, under the `req`
 * and `res` keys: Fastify's own fields plus the matched `route` pattern, the
 * authenticated `userId` and the response `contentLength`.
 *
 * Never a header: a WebSocket upgrade carries its access token in
 * `Sec-WebSocket-Protocol`.
 */
export const requestLogSerializers = {
  req(request: FastifyRequest) {
    return defined({
      method: request.method,
      url: request.url,
      route: request.routeOptions.url,
      host: request.host,
      remoteAddress: request.ip,
      remotePort: request.socket.remotePort,
      userId: request.account?.id,
    });
  },
  res(reply: LoggedReply) {
    return defined({ statusCode: reply.statusCode, contentLength: contentLengthOf(reply) });
  },
};

type LoggerOption = NonNullable<FastifyServerOptions['logger']>;

/** Adds {@link requestLogSerializers} to a Fastify `logger` option; the caller's own serializers win. */
export function withRequestLogSerializers(logger: LoggerOption): LoggerOption {
  if (logger === false) return logger;
  if (logger === true) return { serializers: requestLogSerializers };
  return { ...logger, serializers: { ...requestLogSerializers, ...logger.serializers } };
}

function isWebsocketUpgrade(request: FastifyRequest): boolean {
  return request.headers.upgrade?.toLowerCase() === 'websocket';
}

/**
 * One record per request: "request completed" carries the request beside the
 * response, so "incoming request" and the 404 handler's "Route … not found"
 * have nothing left to add.
 *
 * A WebSocket upgrade is the exception. An accepted one is hijacked and never
 * completes, so it is logged on arrival ("websocket upgrade") or a socket
 * connecting would leave no trace. A refused one also gets its completed record.
 */
export class RequestLogController extends LogController {
  override incomingRequest(request: FastifyRequest): void {
    if (!isWebsocketUpgrade(request) || this.isLogDisabled(request)) return;
    request.log.info({ req: request }, 'websocket upgrade');
  }

  override requestCompleted(
    error: Error | null | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
  ): void {
    if (this.isLogDisabled(request)) return;
    const fields = { req: request, res: reply, responseTime: reply.elapsedTime };
    if (error) {
      reply.log.error({ ...fields, err: error }, 'request errored');
    } else {
      reply.log.info(fields, 'request completed');
    }
  }

  override routeNotFound(): void {}
}

/**
 * The app's request-log controller: {@link RequestLogController}, or Fastify's
 * own two records per request when `verbose` (`LOG_VERBOSE`).
 */
export function createRequestLogController(
  verbose: boolean,
  options?: ConstructorParameters<typeof LogController>[0],
): LogController {
  return verbose ? new LogController(options) : new RequestLogController(options);
}
