import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Locators and actions for the game arena (`/games/:id`) and its trade dialog,
 * so specs read as what a player does and a markup change is fixed in one place.
 */

/** One arena panel, found by the label in its header strip. */
export function panel(page: Page, title: string | RegExp): Locator {
  // Panels are plain divs with no landmark role; `rounded-panel` is the one
  // class every panel shares (components/panel/Panel.tsx).
  return page.locator('div.rounded-panel').filter({ has: page.getByText(title) });
}

/** The holdings-rail row for a symbol; its accessible name carries share and P&L details. */
export function holdingRow(page: Page, symbol: string): Locator {
  return page.getByRole('button', { name: new RegExp(`^${symbol}, \\d+% of holdings`) });
}

/** A stat in the "Your portfolio" panel, e.g. `portfolioStat(page, 'Available cash')`. */
export function portfolioStat(page: Page, label: 'Value' | 'P&L' | 'Available cash' | 'Day'): Locator {
  return panel(page, 'Your portfolio')
    .getByText(label, { exact: true })
    .locator('xpath=following-sibling::div[1]');
}

/** The open-orders table row for a symbol. The whole panel is absent when no order is open. */
export function openOrderRow(page: Page, symbol: string): Locator {
  return panel(page, /^Open Orders/).getByRole('row').filter({ hasText: symbol });
}

/** The arena's quote panel while `symbol` is the selected quote. */
export function quotePanel(page: Page, symbol: string): Locator {
  return panel(page, `Quote · ${symbol}`);
}

/** Opens the search overlay from the arena and picks `symbol`, making it the selected quote. */
export async function selectSymbol(page: Page, symbol: string): Promise<void> {
  await page.getByRole('searchbox', { name: 'Symbol search' }).first().click();
  const overlay = page.getByRole('dialog', { name: 'Search symbol' });
  await overlay.getByRole('searchbox').fill(symbol);
  await overlay.getByRole('button', { name: new RegExp(`^${symbol}\\b`) }).click();
  await expect(quotePanel(page, symbol)).toBeVisible();
}

export type OrderTypeLabel = 'Market' | 'Limit' | 'Stop' | 'Stop limit' | 'Bracket';

/** The trade dialog, with the handful of controls specs keep reaching for. */
export function tradeDialog(page: Page) {
  const root = page.getByRole('dialog', { name: 'Trade Order' });
  return {
    root,
    /** The share-count field (the only number input until a priced order type is picked). */
    shares: root.getByRole('spinbutton').first(),
    typePill: (type: OrderTypeLabel) => root.getByRole('button', { name: type, exact: true }),
    termPill: (term: 'Day' | 'Good til canceled') => root.getByRole('button', { name: term, exact: true }),
    price: (label: 'Limit price' | 'Stop price' | 'Take profit' | 'Stop loss' | 'Entry limit (optional)') =>
      root.getByLabel(label, { exact: true }),
    /** The submit button, whose label states the order: "Buy 10 AAPL". */
    submit: (label: string | RegExp) => root.getByRole('button', { name: label, exact: true }),
    summaryRow: (label: string) =>
      root.getByText(label, { exact: true }).locator('xpath=following-sibling::*[1]'),
  };
}

/** Clicks BUY or SELL on the selected quote and returns the dialog once it is open. */
export async function openTrade(page: Page, side: 'BUY' | 'SELL') {
  await page.getByRole('button', { name: side, exact: true }).click();
  const dialog = tradeDialog(page);
  await expect(dialog.root).toBeVisible();
  return dialog;
}

/** A toast by its title; toasts are `role="status"`. */
export function toast(page: Page, title: string | RegExp): Locator {
  // `includeHidden`: an open modal dialog marks everything outside it
  // `aria-hidden`, toasts included, though they stay on screen above it.
  return page.getByRole('status', { includeHidden: true }).filter({ hasText: title });
}
