import { describe, it, expect } from 'vitest';
import {
  isLiveTick,
  isTradingOpen,
  marketSessionLabel,
  queuedOrderNote,
} from '@/lib/marketSession';

describe('marketSessionLabel', () => {
  it('names each session', () => {
    expect(marketSessionLabel('REGULAR')).toBe('MARKET OPEN');
    expect(marketSessionLabel('PRE')).toBe('PRE-MARKET');
    expect(marketSessionLabel('POST')).toBe('AFTER HOURS');
    expect(marketSessionLabel('OVERNIGHT')).toBe('NIGHT SESSION');
  });

  it('reads everything else, and an unknown status, as closed', () => {
    for (const state of ['CLOSED', 'PREPRE', 'POSTPOST', undefined] as const) {
      expect(marketSessionLabel(state)).toBe('MARKET CLOSED');
    }
  });
});

describe('isTradingOpen', () => {
  it('goes by the server policy', () => {
    expect(isTradingOpen({ state: 'POST', tradingOpen: true })).toBe(true);
    expect(isTradingOpen({ state: 'POST', tradingOpen: false })).toBe(false);
  });

  it('is false until the status has loaded', () => {
    expect(isTradingOpen(undefined)).toBe(false);
  });

  it('falls back to the regular session for a server that sends no policy', () => {
    expect(isTradingOpen({ state: 'REGULAR' })).toBe(true);
    expect(isTradingOpen({ state: 'POST' })).toBe(false);
  });
});

describe('isLiveTick', () => {
  it('takes a tick printed in the session that is open', () => {
    expect(isLiveTick('POST', { state: 'POST', tradingOpen: true })).toBe(true);
    expect(isLiveTick('OVERNIGHT', { state: 'OVERNIGHT', tradingOpen: true })).toBe(true);
  });

  it('drops the regular close echoed during an extended session', () => {
    expect(isLiveTick('REGULAR', { state: 'POST', tradingOpen: true })).toBe(false);
  });

  it('treats a tick with no session as a regular-session price', () => {
    expect(isLiveTick(undefined, { state: 'REGULAR', tradingOpen: true })).toBe(true);
    expect(isLiveTick(undefined, { state: 'POST', tradingOpen: true })).toBe(false);
  });

  it('drops every tick while trading is closed', () => {
    expect(isLiveTick('POST', { state: 'POST', tradingOpen: false })).toBe(false);
    expect(isLiveTick('REGULAR', undefined)).toBe(false);
  });
});

describe('queuedOrderNote', () => {
  it('says the order waits for the open when the market is closed', () => {
    expect(queuedOrderNote('AAPL', { state: 'CLOSED', tradingOpen: false })).toBe(
      'Order will execute at next market open',
    );
    expect(queuedOrderNote('AAPL', undefined)).toBe('Order will execute at next market open');
  });

  it('says the order waits for a trade when a session is open but the stock has not traded in it', () => {
    expect(queuedOrderNote('AAPL', { state: 'POST', tradingOpen: true })).toBe(
      'AAPL has not traded after hours yet. Order will execute when it does',
    );
    expect(queuedOrderNote('AAPL', { state: 'OVERNIGHT', tradingOpen: true })).toBe(
      'AAPL has not traded overnight yet. Order will execute when it does',
    );
    expect(queuedOrderNote('AAPL', { state: 'PRE', tradingOpen: true })).toBe(
      'AAPL has not traded pre-market yet. Order will execute when it does',
    );
  });
});
