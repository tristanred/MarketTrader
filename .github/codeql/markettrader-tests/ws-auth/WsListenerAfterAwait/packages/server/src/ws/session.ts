import type { WebSocket } from 'ws';

declare const app: any;
declare const registry: any;
declare function lookup(id: string): Promise<boolean>;

// GOOD: the session attaches every listener before its first await.
export async function accept(socket: WebSocket, request: any): Promise<void> {
  socket.on('message', () => {
    try { registry.note(socket); } catch { /* ignore */ }
  });
  socket.on('close', () => registry.remove(socket));
  socket.on('error', () => registry.remove(socket));
  await lookup(request.headers.x);
  registry.add(socket);
}

// BAD: a session that awaits before attaching.
export async function acceptLate(socket: WebSocket): Promise<void> {
  await lookup('x');
  socket.on('close', () => registry.remove(socket)); // flagged
}

// GOOD: a socket-typed admission step that awaits but attaches nothing.
export async function admit(socket: WebSocket): Promise<boolean> {
  const ok = await lookup('x');
  if (!ok) socket.close();
  return ok;
}

// GOOD: not ws's WebSocket.
export async function notASocket(emitter: NodeJS.EventEmitter): Promise<void> {
  await lookup('x');
  emitter.on('close', () => {});
}

// The real shape: a factory returning the accept function the route calls.
function createSessions() {
  async function acceptFromFactory(socket: WebSocket): Promise<void> {
    socket.on('close', () => registry.remove(socket));
    await lookup('x');
  }
  return { routeConfig: {}, accept: acceptFromFactory };
}
const sessions = createSessions();

// GOOD: hands its socket to the session synchronously.
app.get('/ws/handoff', { websocket: true }, (socket: any, request: any) => accept(socket, request));

// GOOD: same, through the factory's returned object.
app.get('/ws/factory', { websocket: true }, (socket: any) => sessions.accept(socket));

// BAD: awaits before handing its socket to a function that attaches listeners.
app.get('/ws/handoff-late', { websocket: true }, async (socket: any, request: any) => {
  await lookup(request.headers.x);
  await accept(socket, request); // flagged
});

// BAD: same, through the factory's returned object.
app.get('/ws/factory-late', { websocket: true }, async (socket: any) => {
  await lookup('y');
  await sessions.accept(socket); // flagged
});

// GOOD: after the await the socket only goes to a helper that attaches nothing.
app.get('/ws/admit-late', { websocket: true }, async (socket: any) => {
  socket.on('close', () => registry.remove(socket));
  await lookup('z');
  await admit(socket);
});
