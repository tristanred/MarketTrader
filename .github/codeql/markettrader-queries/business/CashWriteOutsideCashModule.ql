/**
 * @name Cash balance written outside the cash module
 * @description Every update of `gamePlayers.cashBalance` goes through services/cash.ts, whose guarded relative writes keep a balance from being spent twice or overwritten under Postgres READ COMMITTED. A write anywhere else can lose a concurrent debit or refund, or move an open order's reservation without the order.
 * @kind problem
 * @problem.severity warning
 * @id markettrader/cash-write-outside-cash-module
 * @tags correctness
 *       maintainability
 * @precision high
 */

import javascript
import lib.MarketTrader
import business.BusinessLib

/*
 * Inserts of `gamePlayers` (the first balance, when a player joins a game) are
 * not covered: creating a seat is a different operation, and the insert has no
 * earlier value to lose.
 */

from Business::DrizzleWrite w
where
  MarketTrader::isServerSrc(w.getFile()) and
  w.getOp() = "update" and
  w.getTable() = "gamePlayers" and
  exists(Business::payloadValue(w, "cashBalance")) and
  not MarketTrader::serverFile(w.getFile(), "services/cash.ts")
select w,
  "This update of gamePlayers.cashBalance bypasses services/cash.ts. Use debitCash / creditCash, or for what an open order holds reserveForOrder / releaseOrderHold / settleFill in services/order-reservation.ts."
