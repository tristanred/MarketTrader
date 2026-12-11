import { useEffect, useMemo } from 'react';
import { useParams } from 'react-router-dom';
import { useGame } from '@/api/games';
import { usePortfolio, useTradeHistory } from '@/api/trades';
import { useGameSocket } from '@/hooks/useGameSocket';
import { useHoldingsAtCost, useLiveTotalValue, usePositionView } from '@/hooks/usePositionView';
import { useLiveStore } from '@/stores/liveStore';
import { useWatchlists } from '@/api/watchlists';
import { useWatchlistUiStore } from '@/stores/watchlistUiStore';
import { useStockQuote } from '@/api/stocks';
import { useAuthStore } from '@/stores/authStore';
import { useCommandKStore } from '@/stores/commandKStore';
import {
  useSelectedSymbol,
  useSetSelectedSymbol,
} from '@/contexts/SelectedSymbolContext';
import {
  LeaderboardPanel,
  PortfolioPanel,
  QuoteHeader,
  ChartPanel,
  OhlcStrip,
  HoldingsPanel,
  WatchlistPanel,
  DiscoverPanel,
  ActivityPanel,
  SymbolSearchPanel,
  GameStartBanner,
} from '@/components/game/arena';
import { JoinGameCard } from '@/components/game/arena/JoinGameCard';
import { OpenOrdersList } from '@/components/OpenOrdersList';
import { GameTradeDialogs } from '@/components/GameTradeDialogs';
import { useQuoteDialogStore } from '@/stores/quoteDialogStore';
import { Skeleton } from '@/components/ui/skeleton';
import { canTradeIn } from '@/lib/positionView';
import { ApiError } from '@/lib/api';
import type { ActivityEvent } from '@/components/game/arena';
import type { PlayerPortfolio, TradeDirection } from '@markettrader/shared';
import {
  useActivityFeedStore,
  type AchievementActivityEvent,
} from '@/stores/activityFeedStore';
import { useAchievements, type GameAchievementsResponse } from '@/api/achievements';

// Stable reference for the empty selector return so subscribers don't
// re-render every tick when the store has no entries for this game.
const EMPTY_UNLOCKS: readonly AchievementActivityEvent[] = [];

/**
 * Game-detail "arena" page: three-pane grid composed of nine panels with a
 * single SelectedSymbolContext driving the center column. Holdings, watchlist,
 * search, and the ticker tape all write to the context; QuoteHeader and
 * ChartPanel read from it.
 */
export function GameDetailPage() {
  const { gameId = '' } = useParams<{ gameId: string }>();
  const game = useGame(gameId);
  const portfolio = usePortfolio(gameId);
  const watchlists = useWatchlists();
  const selectedWatchlistId = useWatchlistUiStore((s) => s.selectedWatchlistId);
  const tradeHistory = useTradeHistory(gameId);

  const heldSymbols = useMemo(
    () => portfolio.data?.holdings.map((h) => h.symbol) ?? [],
    [portfolio.data],
  );

  const activeWatchlist = useMemo(() => {
    const lists = watchlists.data ?? [];
    return lists.find((l) => l.id === selectedWatchlistId) ?? lists[0] ?? null;
  }, [watchlists.data, selectedWatchlistId]);
  const watchlistSymbols = activeWatchlist?.symbols ?? [];
  const activeWatchlistId = activeWatchlist?.id ?? null;
  const watchlistNotes = activeWatchlist?.notes ?? {};

  // Derive a stable key from the sorted symbol set, then materialize the
  // array from that key. Same key → same array identity → the WS effect
  // doesn't re-fire subscribe just because portfolio.data was refetched
  // into an equal-but-new object.
  const subscribedKey = useMemo(
    () => [...new Set([...heldSymbols, ...watchlistSymbols])].sort().join(','),
    [heldSymbols, watchlistSymbols],
  );
  const subscribedSymbols = useMemo(
    () => (subscribedKey ? subscribedKey.split(',') : []),
    [subscribedKey],
  );
  useGameSocket(gameId, subscribedSymbols, game.data?.viewerGamePlayerId ?? null);

  const initialSymbol = heldSymbols[0] ?? null;

  // 404 → join prompt
  if (game.isError && game.error instanceof ApiError && game.error.status === 404) {
    return <JoinGameCard gameId={gameId} onJoined={() => game.refetch()} />;
  }

  if (game.isLoading || !game.data) {
    return (
      <main className="mx-auto max-w-6xl p-6">
        <Skeleton className="h-7 w-48" />
      </main>
    );
  }

  return (
    <ArenaBody
      gameId={gameId}
      gameData={game.data}
      portfolioData={portfolio.data}
      portfolioObservedAt={portfolio.dataUpdatedAt}
      watchlistSymbols={watchlistSymbols}
      watchlistNotes={watchlistNotes}
      watchlists={watchlists.data ?? []}
      activeWatchlistId={activeWatchlistId}
      tradeHistory={tradeHistory.data ?? []}
      initialSymbol={initialSymbol}
    />
  );
}

interface ArenaBodyProps {
  gameId: string;
  gameData: NonNullable<ReturnType<typeof useGame>['data']>;
  portfolioData: ReturnType<typeof usePortfolio>['data'];
  /** The portfolio query's `dataUpdatedAt`, which the holdings' server prices are observed at. */
  portfolioObservedAt: number;
  watchlistSymbols: string[];
  /** Notes keyed by symbol for the active list; empty when none are written. */
  watchlistNotes: Record<string, string>;
  watchlists: NonNullable<ReturnType<typeof useWatchlists>['data']>;
  activeWatchlistId: string | null;
  tradeHistory: NonNullable<ReturnType<typeof useTradeHistory>['data']>;
  /** Symbol to seed the arena's center column when nothing is selected yet. */
  initialSymbol: string | null;
}

function ArenaBody({
  gameId,
  gameData,
  portfolioData,
  portfolioObservedAt,
  watchlistSymbols,
  watchlistNotes,
  watchlists,
  activeWatchlistId,
  tradeHistory,
  initialSymbol,
}: ArenaBodyProps) {
  const setSelectedSymbol = useSetSelectedSymbol();
  const selectedSymbol = useSelectedSymbol();

  // The SelectedSymbolProvider lives at shell level so global chrome can
  // pivot the arena. Seed the context from the user's first holding (or
  // whatever the caller passed) once data is available. Reacting to
  // `initialSymbol` matters because portfolio.data resolves after the
  // first paint — a mount-only effect would fire before holdings load.
  // Once the user picks anything explicitly, `selectedSymbol` is set
  // and the guard stops this effect from clobbering their choice.
  useEffect(() => {
    if (selectedSymbol === null && initialSymbol) {
      setSelectedSymbol(initialSymbol);
    }
  }, [selectedSymbol, initialSymbol, setSelectedSymbol]);

  // Register the arena's selected-symbol setter with the cmd+k store so the
  // AppShell-level overlay can write back into our context instead of
  // navigating to /symbols/:symbol. Clean up on unmount.
  useEffect(() => {
    const { setArenaSelect } = useCommandKStore.getState();
    setArenaSelect(setSelectedSymbol);
    return () => setArenaSelect(null);
  }, [setSelectedSymbol]);

  const user = useAuthStore((s) => s.user);
  const openTradeOrder = useQuoteDialogStore((s) => s.openTradeOrder);
  const openQuote = useQuoteDialogStore((s) => s.openQuote);

  // Watchlist rows: only the symbol; each row subscribes to its own live
  // price inside <WatchlistPanel> so a tick on one symbol doesn't
  // re-render its siblings.
  const watchlistRows = watchlistSymbols.map((symbol) => {
    const note = watchlistNotes[symbol];
    return { symbol, ...(note ? { note } : {}) };
  });

  // <HoldingsPanel> rows subscribe to their own symbol's live tick, so a tick
  // re-values one row without re-rendering its siblings or this page.
  const holdingRows =
    portfolioData?.holdings.map((h) => ({
      ...h,
      // Server doesn't return company names with holdings yet; HoldingsPanel
      // suppresses the name line while it equals the symbol.
      name: h.symbol,
    })) ?? [];

  // Selected-symbol quote: subscribe only to the selected symbol's live tick
  // (not the whole prices map) so ticks on other symbols don't re-render
  // the parent. The price follows the position view's precedence; the day's
  // change and O/H/L/V come from the quote object that won it, so a tick kept
  // through a reconnect does not pair its old change with a fresher quote's
  // price. They are absent while the holding's server price wins, which carries none.
  const liveTick = useLiveStore((s) =>
    selectedSymbol ? s.pricesBySymbol[selectedSymbol] : undefined,
  );
  const freshQuote = useStockQuote(selectedSymbol ?? '');
  const { price, position } = usePositionView(selectedSymbol, {
    portfolio: portfolioData,
    portfolioObservedAt,
    quote: freshQuote.data,
    quoteObservedAt: freshQuote.dataUpdatedAt,
  });
  const quoted = price?.source === 'quote' ? freshQuote.data : price?.source === 'live' ? liveTick : undefined;
  const quoteData:
    | { last: number; changeAbs?: number; changePct?: number; delayed: boolean }
    | { noQuote: true }
    | undefined = price
    ? {
        last: price.value,
        delayed: price.delayed,
        ...(quoted ? { changeAbs: quoted.change ?? 0, changePct: quoted.changePercent ?? 0 } : {}),
      }
    : position?.valuedAt === 'cost'
      ? { noQuote: true }
      : undefined;

  const achievementsView = useAchievements(gameId);

  // Seed persisted unlock history into the activity store. The store is
  // idempotent on (gamePlayerId, achievementKey), so this composes cleanly
  // with live WS unlocks that may have already arrived.
  useEffect(() => {
    const data = achievementsView.data as GameAchievementsResponse | undefined;
    if (!data) return;
    const seed: AchievementActivityEvent[] = [];
    for (const [gpid, rows] of Object.entries(data.progress)) {
      for (const r of rows) {
        if (!r.unlockedAt) continue;
        const def = data.definitions.find((d) => d.key === r.achievementKey);
        if (!def) continue;
        seed.push({
          gamePlayerId: gpid,
          achievementKey: r.achievementKey,
          name: def.name,
          rarity: def.rarity,
          icon: def.icon,
          unlockedAt: r.unlockedAt,
        });
      }
    }
    useActivityFeedStore.getState().seedUnlocks(gameId, seed);
  }, [achievementsView.data, gameId]);

  const usernamesByGamePlayer = useMemo(() => {
    const m: Record<string, string> = {};
    for (const e of gameData.leaderboard ?? []) m[e.gamePlayerId] = e.username;
    return m;
  }, [gameData.leaderboard]);

  const achievementUnlocksMap = useActivityFeedStore((s) => s.unlocks);
  const achievementUnlocks = achievementUnlocksMap[gameId] ?? EMPTY_UNLOCKS;

  // Merge trades + achievement unlocks into a single chronological feed,
  // capped at 25 rows. Trade history is viewer-scoped (server only returns
  // the viewer's trades for now); achievement rows cover every player.
  const activityEvents: ActivityEvent[] = useMemo(() => {
    const tradeEvents: ActivityEvent[] = tradeHistory.map((t) => ({
      kind: 'trade',
      at: t.executedAt,
      player: user?.username ?? '—',
      direction: t.direction,
      quantity: t.quantity,
      symbol: t.symbol,
      price: t.price,
    }));
    const achEvents: ActivityEvent[] = achievementUnlocks.map((u) => ({
      kind: 'achievement',
      id: `${u.gamePlayerId}:${u.achievementKey}`,
      at: u.unlockedAt,
      player: usernamesByGamePlayer[u.gamePlayerId] ?? 'player',
      achievementKey: u.achievementKey,
      name: u.name,
      rarity: u.rarity,
      icon: u.icon,
    }));
    return [...tradeEvents, ...achEvents]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 25);
  }, [tradeHistory, achievementUnlocks, usernamesByGamePlayer, user?.username]);

  return (
    // `min-w-0` on each column is load-bearing: grid items default to
    // `min-width: auto`, so any panel with a wide intrinsic minimum would
    // otherwise push the track out and scroll the whole document sideways
    // rather than being constrained by its column.
    <main className="mx-auto grid w-full max-w-[1600px] grid-cols-1 gap-2 p-3 lg:grid-cols-[300px_1fr_300px]">
      {gameData.status === 'pending' ? (
        <GameStartBanner startDate={gameData.startDate} className="min-w-0 lg:col-span-3" />
      ) : null}
      <aside className="flex min-w-0 flex-col gap-2">
        <LivePortfolioPanel
          portfolio={portfolioData}
          portfolioObservedAt={portfolioObservedAt}
          startingBalance={gameData.startingBalance}
        />
        {/* Totals first, then the positions they're made of. The pair stays in
            this order when the grid collapses to one column, so holdings is
            always directly beneath the portfolio. */}
        <HoldingsPanel rows={holdingRows} portfolioObservedAt={portfolioObservedAt} onSelect={setSelectedSymbol} />
        {/* On narrow viewports the grid collapses to one column, so surface
            the search bar at the foot of this rail (above the quote). At
            lg+ the right rail owns it. */}
        <SymbolSearchPanel onSelect={setSelectedSymbol} className="lg:hidden" />
      </aside>

      <section className="flex min-w-0 flex-col gap-2">
        {/* Center column rather than a rail for horizontal room (per-row
            sparklines, full-length usernames); first so standings are the
            first thing seen on the page. */}
        <LeaderboardPanel
          gameId={gameId}
          entries={gameData.leaderboard ?? []}
          startingBalance={gameData.startingBalance}
        />
        <QuoteHeader
          symbol={selectedSymbol}
          {...quoteData}
          {...(selectedSymbol ? { onOpenQuote: () => openQuote(selectedSymbol) } : {})}
          {...(selectedSymbol && canTradeIn(gameData.status)
            ? {
                onTrade: (direction: TradeDirection) => openTradeOrder(selectedSymbol, direction),
              }
            : {})}
        />
        <ChartPanel symbol={selectedSymbol} gameId={gameId} />
        <OhlcStrip open={quoted?.open} high={quoted?.high} low={quoted?.low} volume={quoted?.volume} />
        <OpenOrdersList gameId={gameId} />
      </section>

      <aside className="flex min-w-0 flex-col gap-2">
        <SymbolSearchPanel onSelect={setSelectedSymbol} className="hidden lg:block" />
        <DiscoverPanel gameId={gameId} onSelect={setSelectedSymbol} />
        <WatchlistPanel
          rows={watchlistRows}
          onSelect={setSelectedSymbol}
          watchlistId={activeWatchlistId}
          lists={watchlists}
          onSelectList={(id) => useWatchlistUiStore.getState().setSelected(id)}
        />
        <ActivityPanel events={activityEvents} />
      </aside>

      {/* The dialogs live in a global store so chrome (ticker tape, status
          strip) can open them. Trading from the quote modal pivots the arena
          to that ticker — the modal lets players jump symbols mid-quote. */}
      <GameTradeDialogs
        gameId={gameId}
        game={gameData}
        fallbackSymbol={selectedSymbol}
        onTradeSymbol={setSelectedSymbol}
      />
    </main>
  );
}

/**
 * The player's portfolio totals, re-valued at live ticks. Its own component so
 * a tick re-renders this panel rather than the whole arena.
 */
function LivePortfolioPanel({
  portfolio,
  portfolioObservedAt,
  startingBalance,
}: {
  portfolio: PlayerPortfolio | undefined;
  portfolioObservedAt: number;
  startingBalance: number;
}) {
  const value = useLiveTotalValue(portfolio, portfolioObservedAt) ?? startingBalance;
  const atCost = useHoldingsAtCost(portfolio);
  const pnlPct = startingBalance > 0 ? ((value - startingBalance) / startingBalance) * 100 : 0;
  return (
    <PortfolioPanel
      value={value}
      pnlPct={pnlPct}
      cash={portfolio?.cashBalance ?? 0}
      // Day P&L not available from server yet.
      dayPnl={0}
      carriesAtCost={atCost > 0}
    />
  );
}
