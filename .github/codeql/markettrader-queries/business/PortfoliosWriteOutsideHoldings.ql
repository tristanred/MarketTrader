/**
 * @name Holdings written outside the holdings module
 * @description Every insert, update and delete on `portfolios` goes through services/holdings.ts, whose guarded relative writes keep `reserved_quantity` equal to the shares open sell orders hold and delete a row (and its marks) only when no shares are left. A write anywhere else can strand an open order or leave a closed position behind.
 * @kind problem
 * @problem.severity warning
 * @id markettrader/portfolios-write-outside-holdings
 * @tags correctness
 *       maintainability
 * @precision high
 */

import javascript
import lib.MarketTrader
import business.BusinessLib

/**
 * The holdings module, and the one-time conversion that rebuilt holdings for
 * orders placed before `reserved_quantity` existed (it runs once, alone, in a
 * single transaction, and checks the invariant itself before committing).
 */
predicate ownsHoldingsWrites(File f) {
  MarketTrader::serverFile(f, "services/holdings.ts") or
  MarketTrader::serverFile(f, "db/backfill-reserved-quantity.ts")
}

from Business::DrizzleWrite w
where
  MarketTrader::isServerSrc(w.getFile()) and
  w.getTable() = "portfolios" and
  not ownsHoldingsWrites(w.getFile())
select w,
  "This " + w.getOp() +
    " on portfolios bypasses services/holdings.ts, so nothing keeps reserved_quantity in step with open sell orders or closes the position with its marks. Use reserveShares / releaseShares / removeReservedShares / removeAvailableShares / addShares / wipeHoldings instead."
