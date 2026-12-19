import type { WebSocket } from 'ws';
import { WS_INVALID_FRAME_CLOSE_CODE } from './close-codes.js';

declare const admission: Promise<object | null>;
declare function decode(raw: unknown): object | undefined;

// GOOD: the session's shape — the refusal sits in a promise continuation
// queued from inside the listener, so it is still nested in it.
export function accept(socket: WebSocket): void {
  let frames: Promise<void> = Promise.resolve();
  socket.on('message', (raw: unknown) => {
    try {
      frames = frames
        .then(() => admission)
        .then(async (session) => {
          if (!session) return;
          if (decode(raw) === undefined) socket.close(WS_INVALID_FRAME_CLOSE_CODE, 'Invalid frame');
        });
    } catch {
      // logged
    }
  });
}

// BAD: the shape the game route had before the session — the frame handler is
// defined beside the listener and only called from it.
export function acceptWithOuterHandler(socket: WebSocket): void {
  const apply = (raw: unknown): void => {
    if (decode(raw) === undefined) socket.close(WS_INVALID_FRAME_CLOSE_CODE, 'Invalid frame'); // flagged
  };
  socket.on('message', (raw: unknown) => {
    try {
      apply(raw);
    } catch {
      // logged
    }
  });
}
