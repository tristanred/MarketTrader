import http from 'node:http';

/** What {@link send} resolves with: the status, the response headers and the body as text. */
export interface HttpReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/**
 * One HTTP request to the load server on a connection of its own.
 *
 * Not `fetch`: on Windows under Node 26 a `fetch` that reuses a pooled
 * connection after a second or two of idle waits tens of seconds before the
 * request reaches the server, which would be reported as the server's latency.
 * `node:http` does not, with or without keep-alive.
 */
export function send(
  url: string,
  options: { method?: string; headers?: Record<string, string>; json?: unknown; timeoutMs?: number } = {},
): Promise<HttpReply> {
  const body = options.json === undefined ? undefined : JSON.stringify(options.json);
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {
        agent: false,
        method: options.method ?? 'GET',
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...options.headers },
        timeout: options.timeoutMs ?? 30_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString() }),
        );
        response.on('error', reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error(`${options.method ?? 'GET'} ${url} timed out`)));
    request.on('error', reject);
    request.end(body);
  });
}

/** {@link send}, refusing any status but `expected` with the response body in the error. */
export async function sendOk(
  url: string,
  expected: number,
  options: Parameters<typeof send>[1] = {},
): Promise<HttpReply> {
  const reply = await send(url, options);
  if (reply.status !== expected) {
    throw new Error(`${options.method ?? 'GET'} ${url}: expected ${expected}, got ${reply.status} ${reply.body.slice(0, 200)}`);
  }
  return reply;
}
