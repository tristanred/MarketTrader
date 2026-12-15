import { describe, it, expect } from 'vitest';
import { MockMarketStatus } from '../../../src/providers/market-status/mock.js';

describe('MockMarketStatus', () => {
  it('starts in the regular session', async () => {
    expect(await new MockMarketStatus().getStatus()).toMatchObject({ state: 'REGULAR', source: 'mock' });
  });

  it('reports the state it was last given until reset', async () => {
    const status = new MockMarketStatus();
    status.setState('CLOSED');
    expect((await status.getStatus()).state).toBe('CLOSED');
    status.reset();
    expect((await status.getStatus()).state).toBe('REGULAR');
  });
});
