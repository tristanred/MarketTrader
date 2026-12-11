import { vi } from 'vitest';

/**
 * The one WebSocket fake for the live-socket suites. Opens on the next timer
 * tick, like a real handshake, and never opens or delivers once closed — a
 * fake that does lets a dead socket flip a status back to `live`.
 */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readonly protocols: string[];
  readyState: number = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((evt: { data: unknown }) => void) | null = null;
  onclose: ((evt: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols === undefined ? [] : [protocols].flat();
    FakeWebSocket.instances.push(this);
    setTimeout(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    }, 0);
  }

  /** The newest socket; throws when none was opened. */
  static latest(): FakeWebSocket {
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    if (!ws) throw new Error('no WebSocket was opened');
    return ws;
  }

  /** Swaps the global for the fake and forgets earlier instances. */
  static install(): void {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error('send on a socket that is not open');
    this.sent.push(data);
  }

  /** Client-initiated close; a real one carries 1005 (no status received). */
  close(): void {
    this.closeWith(1005);
  }

  /** Server-initiated close carrying a status code. */
  closeWith(code: number): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  /** A network fault: browsers fire `error`, then `close` with 1006. */
  fail(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.onerror?.();
    this.closeWith(1006);
  }

  receive(data: unknown): void {
    if (this.readyState !== FakeWebSocket.OPEN) return;
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  /** Delivers a frame exactly as given — for malformed or binary payloads. */
  receiveRaw(data: unknown): void {
    if (this.readyState !== FakeWebSocket.OPEN) return;
    this.onmessage?.({ data });
  }
}
