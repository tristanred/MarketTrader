import { describe, it, expect } from 'vitest';
import { returnPathFrom } from '@/lib/returnPath';

describe('returnPathFrom', () => {
  it('returns the path the visitor was turned away from', () => {
    expect(returnPathFrom({ from: '/join/ABCD2345' })).toBe('/join/ABCD2345');
    expect(returnPathFrom({ from: '/games/g1/leaderboard?range=1w#top' })).toBe(
      '/games/g1/leaderboard?range=1w#top',
    );
  });

  it('falls back to the games list when there is nothing to return to', () => {
    expect(returnPathFrom(null)).toBe('/');
    expect(returnPathFrom(undefined)).toBe('/');
    expect(returnPathFrom('/join/ABCD2345')).toBe('/');
    expect(returnPathFrom({})).toBe('/');
    expect(returnPathFrom({ from: 42 })).toBe('/');
  });

  it('never returns an address on another origin', () => {
    expect(returnPathFrom({ from: 'https://example.test/join/ABCD2345' })).toBe('/');
    expect(returnPathFrom({ from: '//example.test/join' })).toBe('/');
    expect(returnPathFrom({ from: '/\\example.test' })).toBe('/');
    expect(returnPathFrom({ from: 'join/ABCD2345' })).toBe('/');
  });

  it('does not send a signed-in visitor back to an auth page', () => {
    expect(returnPathFrom({ from: '/login' })).toBe('/');
    expect(returnPathFrom({ from: '/register?x=1' })).toBe('/');
    expect(returnPathFrom({ from: '/login/' })).toBe('/');
    expect(returnPathFrom({ from: '/loginhelp' })).toBe('/loginhelp');
  });
});
