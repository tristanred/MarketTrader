import type { WebSocket } from 'ws';
import type { WsGameWideEvent, WsServerEvent, StockQuote, WsPriceUpdateEvent } from '@markettrader/shared';
import { meters } from '../observability/telemetry.js';

/**
 * True while a socket is CONNECTING or OPEN. Admission counts only these, so an
 * entry whose `close` was never heard cannot hold one of the user's slots forever.
 */
export function isLive(socket: WebSocket): boolean {
  return socket.readyState === 0 /* CONNECTING */ || socket.readyState === 1 /* OPEN */;
}

/**
 * Represents a connected player's WebSocket session within a game room.
 * Tracks identity and per-client symbol subscriptions for filtered price updates.
 */
export interface ClientEntry {
  playerId: string;
  /** Ticker symbols this client has subscribed to via a subscribe event. */
  subscriptions: Set<string>;
}

/**
 * Per-app-instance registry of connected WebSocket clients, keyed by gameId.
 * Each entry tracks the user identity and their price-update symbol subscriptions.
 */
export class GameClientRegistry {
  private readonly games = new Map<string, Map<WebSocket, ClientEntry>>();

  add(gameId: string, playerId: string, socket: WebSocket): void {
    if (!this.games.has(gameId)) {
      this.games.set(gameId, new Map());
    }
    const clients = this.games.get(gameId)!;
    // Only count sockets that are genuinely new. Re-adding an existing socket
    // leaves the Map size unchanged, and an unconditional +1 would make the
    // gauge climb forever without a matching decrement.
    if (!clients.has(socket)) meters.wsClients.add(1, { scope: 'game' });
    clients.set(socket, { playerId, subscriptions: new Set() });
  }

  remove(gameId: string, socket: WebSocket): void {
    const clients = this.games.get(gameId);
    if (!clients) return;
    if (clients.delete(socket)) meters.wsClients.add(-1, { scope: 'game' });
    if (clients.size === 0) this.games.delete(gameId);
  }

  getClients(gameId: string): ReadonlyMap<WebSocket, ClientEntry> {
    return this.games.get(gameId) ?? new Map();
  }

  getEntry(gameId: string, socket: WebSocket): ClientEntry | undefined {
    return this.games.get(gameId)?.get(socket);
  }

  getActiveGameIds(): string[] {
    return [...this.games.keys()];
  }

  /** Live (CONNECTING or OPEN) sockets `userId` holds across every game — read by the `wsConnections` limit. */
  countForUser(userId: string): number {
    let count = 0;
    for (const clients of this.games.values()) {
      for (const [socket, entry] of clients) {
        if (entry.playerId === userId && isLive(socket)) count += 1;
      }
    }
    return count;
  }

  /** Every registered socket across all games — walked by the heartbeat. */
  *sockets(): Iterable<WebSocket> {
    for (const clients of this.games.values()) yield* clients.keys();
  }

  /**
   * Broadcast an event to every OPEN socket in a game. Typed to
   * {@link WsGameWideEvent} so a private event cannot reach a rival by mistake:
   * those go through {@link sendToPlayer}.
   */
  broadcast(gameId: string, event: WsGameWideEvent): void {
    const clients = this.games.get(gameId);
    if (!clients) return;
    const payload = JSON.stringify(event);
    for (const [socket] of clients) {
      if (socket.readyState === 1 /* OPEN */) {
        try { socket.send(payload); } catch { /* socket closed between check and send */ }
      }
    }
  }

  /**
   * Sends an event to the OPEN sockets `userId` holds in one game, and to no
   * other socket. Everything about one player's orders goes this way.
   */
  sendToPlayer(gameId: string, userId: string, event: WsServerEvent): void {
    const clients = this.games.get(gameId);
    if (!clients) return;
    let payload: string | undefined;
    for (const [socket, entry] of clients) {
      if (entry.playerId !== userId || socket.readyState !== 1 /* OPEN */) continue;
      payload ??= JSON.stringify(event);
      try { socket.send(payload); } catch { /* socket closed between check and send */ }
    }
  }

  /**
   * Closes the live sockets `userId` holds in one game, and no other. Each
   * leaves the registry through its session's own `close` listener; until then
   * it is CLOSING, which every send here skips.
   */
  closePlayer(gameId: string, userId: string, code: number, reason: string): void {
    const clients = this.games.get(gameId);
    if (!clients) return;
    for (const [socket, entry] of clients) {
      if (entry.playerId !== userId || !isLive(socket)) continue;
      try { socket.close(code, reason); } catch { /* already closing */ }
    }
  }

  /**
   * Sends one event to a single socket — used for unicast replay on connect.
   * Silently skips sockets in a non-OPEN state, matching {@link broadcast}'s
   * fail-soft posture.
   */
  sendToSocket(socket: WebSocket, event: WsServerEvent): void {
    if (socket.readyState !== 1 /* OPEN */) return;
    try { socket.send(JSON.stringify(event)); } catch { /* socket may have closed between readyState check and send */ }
  }

  /**
   * Broadcast a price_update event filtered to each client's subscribed symbols.
   * Clients with no subscriptions receive nothing.
   */
  broadcastFiltered(gameId: string, quotes: StockQuote[]): void {
    const clients = this.games.get(gameId);
    if (!clients) return;
    for (const [socket, entry] of clients) {
      if (socket.readyState !== 1 /* OPEN */) continue;
      if (entry.subscriptions.size === 0) continue;
      const relevant = quotes.filter((q) => entry.subscriptions.has(q.symbol));
      if (relevant.length === 0) continue;
      const event: WsPriceUpdateEvent = { event: 'price_update', data: relevant };
      try { socket.send(JSON.stringify(event)); } catch { /* socket closed between check and send */ }
    }
  }
}
