/**
 * @name Absolute cash or share-count write
 * @description gamePlayers.cashBalance, portfolios.quantity and portfolios.reservedQuantity must be updated relative to the stored value (a sql`` expression), because an absolute value computed from an earlier read loses concurrent updates under READ COMMITTED.
 * @kind problem
 * @problem.severity warning
 * @id markettrader/absolute-balance-write
 * @tags correctness
 *       maintainability
 * @precision high
 */

import javascript
import lib.MarketTrader
import business.BusinessLib

/**
 * The two absolute balance writes `services/cash.ts` exists to own:
 * - `setCashBalance` sets the balance to an operator-chosen value (admin cash edit);
 * - `resetGameCash` restores every player to `startingBalance` for a reset that
 *   deletes their trades and holdings in the same transaction.
 * Neither derives the new value from an earlier read, so there is no update to
 * lose. The exemption is tied to the value as well as the function (the
 * function's own `value` / `startingBalance` parameter, written as passed), so
 * any other absolute write in them, or anywhere else in the module, is still
 * flagged. Every other cash write is confined to the module by
 * `cash-write-outside-cash-module`.
 */
predicate intentionalAbsoluteWrite(Business::DrizzleWrite w, DataFlow::Node value) {
  MarketTrader::serverFile(w.getFile(), "services/cash.ts") and
  exists(Function f, Parameter p, string fn, string param |
    fn = "setCashBalance" and param = "value"
    or
    fn = "resetGameCash" and param = "startingBalance"
  |
    w.getContainer() = f and
    f.getName() = fn and
    p = f.getAParameter() and
    p.getName() = param and
    value.getALocalSource() = DataFlow::parameterNode(p)
  )
}

/**
 * The one-time reserved-quantity conversion writes each holding as rebuilt from
 * the player's executed trades. It runs once, before any worker or route
 * exists, in a single transaction: there is no concurrent update to lose, and
 * no stored value the result could be expressed relative to (the row may not
 * exist at all).
 */
predicate inOneTimeConversion(Business::DrizzleWrite w) {
  MarketTrader::serverFile(w.getFile(), "db/backfill-reserved-quantity.ts")
}

from Business::DrizzleWrite w, string column, DataFlow::Node value
where
  MarketTrader::isServerSrc(w.getFile()) and
  w.getOp() = "update" and
  (
    w.getTable() = "gamePlayers" and column = "cashBalance"
    or
    w.getTable() = "portfolios" and column = ["quantity", "reservedQuantity"]
  ) and
  value = Business::payloadValue(w, column) and
  not Business::isSqlTemplate(value.asExpr()) and
  not intentionalAbsoluteWrite(w, value) and
  not inOneTimeConversion(w)
select value,
  "Absolute write to " + w.getTable() + "." + column +
    ": a value computed from an earlier read overwrites concurrent changes. Write it relative to the column, e.g. sql`${" +
    w.getTable() + "." + column + "} + ${delta}`, with a guard predicate in the where clause."
