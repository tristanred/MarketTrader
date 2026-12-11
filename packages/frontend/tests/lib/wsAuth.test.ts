import { describe, expect, it } from 'vitest';
import {
  WS_AUTH_SUBPROTOCOL,
  WS_CREDENTIAL_STALE_AFTER_MS,
  WS_INVALID_FRAME_CLOSE_CODE,
  WS_LIMIT_EXCEEDED_CLOSE_CODE,
  WS_POLICY_CLOSE_CODE,
  classifyClose,
  wsAuthProtocols,
} from '@/lib/wsAuth';

/**
 * These values are the wire contract with the server and are duplicated in
 * `packages/server/src/ws/subprotocol.ts` and `close-codes.ts` — `shared`
 * carries types only, so a literal assertion on each side is what makes a
 * one-sided change fail loudly instead of silently breaking reconnects.
 */
describe('the WebSocket wire contract', () => {
  it('pins the limit-exceeded close code', () => {
    expect(WS_LIMIT_EXCEEDED_CLOSE_CODE).toBe(4429);
  });

  it('keeps all three codes distinct', () => {
    expect(
      new Set([WS_POLICY_CLOSE_CODE, WS_INVALID_FRAME_CLOSE_CODE, WS_LIMIT_EXCEEDED_CLOSE_CODE])
        .size,
    ).toBe(3);
  });

  it('pins the auth subprotocol', () => {
    expect(WS_AUTH_SUBPROTOCOL).toBe('markettrader.auth.v1');
  });

  it('pins the credential close code', () => {
    expect(WS_POLICY_CLOSE_CODE).toBe(1008);
  });

  it('pins the invalid-frame close code', () => {
    expect(WS_INVALID_FRAME_CLOSE_CODE).toBe(4400);
  });

  it('keeps the two codes distinct', () => {
    expect(WS_INVALID_FRAME_CLOSE_CODE).not.toBe(WS_POLICY_CLOSE_CODE);
  });

  it('offers the marker first and the token second', () => {
    expect(wsAuthProtocols('jwt.token.here')).toEqual([WS_AUTH_SUBPROTOCOL, 'jwt.token.here']);
  });
});

describe('classifyClose', () => {
  const openedAt = 1_000_000;
  const established = openedAt + WS_CREDENTIAL_STALE_AFTER_MS;
  const justOpened = openedAt + WS_CREDENTIAL_STALE_AFTER_MS - 1;

  it('reads a policy close on a long-open socket as an expired token', () => {
    expect(classifyClose(WS_POLICY_CLOSE_CODE, openedAt, established)).toBe('credential-stale');
  });

  it('reads a policy close right after open as an authorization refusal', () => {
    // A refusal (not a member, account disabled) lands within milliseconds of
    // the handshake; a fresh token would not fix it, so refreshing would spin.
    expect(classifyClose(WS_POLICY_CLOSE_CODE, openedAt, justOpened)).toBe('refused');
  });

  it('reads a policy close on a socket that never opened as a refusal', () => {
    expect(classifyClose(WS_POLICY_CLOSE_CODE, 0, established)).toBe('refused');
  });

  it('gives a rejected frame its own kind, however long the socket was open', () => {
    // Sharing 1008 with the credential paths made a long-open socket burn a
    // token refresh, reconnect, re-send the same bad frame, and only then back
    // off — and every future non-credential 1008 would inherit that.
    expect(classifyClose(WS_INVALID_FRAME_CLOSE_CODE, openedAt, established)).toBe('invalid-frame');
  });

  it('gives a connection-limit close its own kind, however long the socket was open', () => {
    expect(classifyClose(WS_LIMIT_EXCEEDED_CLOSE_CODE, openedAt, established)).toBe('limit-exceeded');
  });

  it('reads any other close as a dropped connection', () => {
    for (const code of [1000, 1001, 1005, 1006, 1011, 4000]) {
      expect(classifyClose(code, openedAt, established)).toBe('dropped');
    }
  });
});
