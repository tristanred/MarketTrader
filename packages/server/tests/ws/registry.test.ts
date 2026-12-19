import { describe, it, expect, beforeEach } from 'vitest';
import { GameClientRegistry } from '../../src/ws/registry.js';
import type { WebSocket } from 'ws';

function makeMockSocket(readyState = 1): WebSocket {
  return { readyState } as unknown as WebSocket;
}

describe('GameClientRegistry', () => {
  let registry: GameClientRegistry;

  beforeEach(() => {
    registry = new GameClientRegistry();
  });

  it('adds and retrieves a client entry for a game', () => {
    const socket = makeMockSocket();
    registry.add('game-1', 'user-1', socket);
    expect(registry.getClients('game-1').size).toBe(1);
  });

  it('stores an empty subscription set per entry', () => {
    const socket = makeMockSocket();
    registry.add('game-1', 'user-1', socket);
    const entry = registry.getEntry('game-1', socket);
    expect(entry).toBeDefined();
    expect(entry!.playerId).toBe('user-1');
    expect(entry!.subscriptions).toBeInstanceOf(Set);
    expect(entry!.subscriptions.size).toBe(0);
  });

  it('removes a client', () => {
    const socket = makeMockSocket();
    registry.add('game-1', 'user-1', socket);
    registry.remove('game-1', socket);
    expect(registry.getClients('game-1').size).toBe(0);
  });

  it('removes the game key when the last client disconnects', () => {
    const socket = makeMockSocket();
    registry.add('game-1', 'user-1', socket);
    registry.remove('game-1', socket);
    expect(registry.getActiveGameIds()).not.toContain('game-1');
  });

  it('returns empty map for unknown game', () => {
    expect(registry.getClients('unknown').size).toBe(0);
  });

  it('broadcasts to all OPEN sockets and skips CLOSED sockets', () => {
    const messages: string[] = [];
    const openSocket = { readyState: 1, send: (m: string) => messages.push(m) } as unknown as WebSocket;
    const closedSocket = { readyState: 3, send: (m: string) => messages.push(m) } as unknown as WebSocket;
    registry.add('game-1', 'user-1', openSocket);
    registry.add('game-1', 'user-2', closedSocket);
    registry.broadcast('game-1', { event: 'leaderboard_update', data: [] });
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]!)).toMatchObject({ event: 'leaderboard_update' });
  });

  it('sendToPlayer reaches every OPEN socket of that user in that game, and no other socket', () => {
    const got: Record<string, string[]> = {};
    const socket = (name: string, readyState = 1) =>
      ({ readyState, send: (m: string) => (got[name] ??= []).push(m) }) as unknown as WebSocket;
    registry.add('game-1', 'owner', socket('owner-tab-1'));
    registry.add('game-1', 'owner', socket('owner-tab-2'));
    registry.add('game-1', 'owner', socket('owner-closed', 3));
    registry.add('game-1', 'rival', socket('rival'));
    registry.add('game-2', 'owner', socket('owner-other-game'));

    registry.sendToPlayer('game-1', 'owner', {
      event: 'order_cancelled', data: { playerId: 'owner', tradeId: 't', reason: 'USER_CANCELLED' },
    });

    expect(Object.keys(got).sort()).toEqual(['owner-tab-1', 'owner-tab-2']);
  });

  it('broadcast accepts only whole-game events', () => {
    const messages: string[] = [];
    registry.add('game-1', 'user-1', { readyState: 1, send: (m: string) => messages.push(m) } as unknown as WebSocket);
    const privateEvent = {
      event: 'trade_executed',
      data: { playerId: 'user-1', symbol: 'AAPL', direction: 'buy', quantity: 1, price: 1, executedAt: '' },
    } as const;
    // The pin is the directive: it fails typecheck the day broadcast accepts a private event.
    // @ts-expect-error trade_executed is not a WsGameWideEvent; it goes through sendToPlayer
    registry.broadcast('game-1', privateEvent);
    registry.sendToPlayer('game-1', 'user-1', privateEvent);
    expect(messages).toHaveLength(2);
  });

  it('broadcastFiltered sends only to clients subscribed to the symbols', () => {
    const messages1: string[] = [];
    const messages2: string[] = [];
    const s1 = { readyState: 1, send: (m: string) => messages1.push(m) } as unknown as WebSocket;
    const s2 = { readyState: 1, send: (m: string) => messages2.push(m) } as unknown as WebSocket;
    registry.add('game-1', 'user-1', s1);
    registry.add('game-1', 'user-2', s2);
    registry.getEntry('game-1', s1)!.subscriptions.add('AAPL');
    // s2 has no subscriptions
    const quotes = [
      { symbol: 'AAPL', price: 100, change: 0, changePercent: 0, fetchedAt: '' },
    ];
    registry.broadcastFiltered('game-1', quotes);
    expect(messages1).toHaveLength(1);
    expect(messages2).toHaveLength(0);
  });

  it('getActiveGameIds returns all gameIds with connected clients', () => {
    registry.add('game-1', 'u1', makeMockSocket());
    registry.add('game-2', 'u2', makeMockSocket());
    expect(registry.getActiveGameIds()).toContain('game-1');
    expect(registry.getActiveGameIds()).toContain('game-2');
    expect(registry.getActiveGameIds()).toHaveLength(2);
  });

  describe('sendToSocket', () => {
    it('sends only to the specified socket, not the whole game', () => {
      const messagesA: string[] = [];
      const messagesB: string[] = [];
      const a = { readyState: 1, send: (m: string) => messagesA.push(m) } as unknown as WebSocket;
      const b = { readyState: 1, send: (m: string) => messagesB.push(m) } as unknown as WebSocket;
      registry.add('g1', 'u1', a);
      registry.add('g1', 'u2', b);

      registry.sendToSocket(a, { event: 'price_update', data: [] });

      expect(messagesA).toHaveLength(1);
      expect(messagesB).toHaveLength(0);
    });

    it('skips a non-OPEN socket silently', () => {
      const messages: string[] = [];
      const socket = { readyState: 3, send: (m: string) => messages.push(m) } as unknown as WebSocket;
      registry.add('g1', 'u1', socket);

      registry.sendToSocket(socket, { event: 'price_update', data: [] });

      expect(messages).toHaveLength(0);
    });
  });

  it('exposes sockets across every game for the heartbeat to walk', () => {
    const a = { readyState: 1, send: () => {} } as unknown as WebSocket;
    const b = { readyState: 1, send: () => {} } as unknown as WebSocket;
    registry.add('game-1', 'p1', a);
    registry.add('game-2', 'p2', b);
    expect([...registry.sockets()]).toEqual([a, b]);
  });

  it('counts a user’s sockets across every game', () => {
    registry.add('game-1', 'user-1', makeMockSocket());
    registry.add('game-2', 'user-1', makeMockSocket());
    registry.add('game-1', 'user-2', makeMockSocket());
    expect(registry.countForUser('user-1')).toBe(2);
    expect(registry.countForUser('user-2')).toBe(1);
    expect(registry.countForUser('nobody')).toBe(0);
  });

  it('does not count a socket that is no longer live toward the user’s connections', () => {
    registry.add('game-1', 'user-1', makeMockSocket(1));
    registry.add('game-1', 'user-1', makeMockSocket(0)); // CONNECTING
    registry.add('game-2', 'user-1', makeMockSocket(3)); // CLOSED
    registry.add('game-2', 'user-1', makeMockSocket(2)); // CLOSING
    expect(registry.countForUser('user-1')).toBe(2);
  });
});
