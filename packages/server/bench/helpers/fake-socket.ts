import type { WebSocket } from 'ws';

/** A socket that is open and discards what it is sent, counting the frames. */
export interface FakeSocket {
  readonly socket: WebSocket;
  /** Frames sent to this socket so far. */
  sent(): number;
}

/**
 * Stands in for a client socket in a registry benchmark: `readyState` is OPEN
 * and `send` is the only method a broadcast calls. The cast is the point: a real
 * socket would put the network into a measurement of the fan-out loop.
 */
export function fakeSocket(): FakeSocket {
  let frames = 0;
  const socket = {
    readyState: 1,
    OPEN: 1,
    send() {
      frames += 1;
    },
    close() {},
    terminate() {},
    ping() {},
    on() {
      return socket;
    },
  };
  return { socket: socket as unknown as WebSocket, sent: () => frames };
}
