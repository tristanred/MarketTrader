import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameEndBanner } from '@/components/game/arena/GameEndBanner';

function renderBanner(endDate: string) {
  render(
    <MemoryRouter>
      <GameEndBanner gameId="g1" endDate={endDate} />
    </MemoryRouter>,
  );
  return screen.getByRole('region', { name: 'Game ended' });
}

describe('GameEndBanner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-10T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('says trading is closed and links to the final standings', () => {
    const banner = renderBanner('2026-06-09T20:00:00Z');

    expect(banner).toHaveTextContent('Trading is closed');
    expect(screen.getByRole('link', { name: 'Final standings' })).toHaveAttribute(
      'href',
      '/games/g1/leaderboard',
    );
  });

  it('names the scheduled end once it has passed', () => {
    const banner = renderBanner('2026-06-09T20:00:00Z');

    const when = new Date('2026-06-09T20:00:00Z').toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    expect(banner).toHaveTextContent(`Game ended ${when}`);
  });

  it('gives no time for a game ended ahead of schedule', () => {
    const banner = renderBanner('2026-06-20T20:00:00Z');

    expect(banner).toHaveTextContent('Game ended·Trading is closed');
  });
});
