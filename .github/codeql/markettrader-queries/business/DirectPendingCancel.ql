/**
 * @name Pending trade cancelled without the cancel helper
 * @description Flipping an open (pending or working) trade to 'cancelled' must release what it holds (cash for a buy, shares for a sell) and cascade to bracket legs; only cancelOpenOrder does that, so other code must call it instead of writing the status.
 * @kind problem
 * @problem.severity warning
 * @id markettrader/direct-pending-cancel
 * @tags correctness
 *       maintainability
 * @precision high
 */

import javascript
import lib.MarketTrader
import business.BusinessLib

/**
 * The order-lifecycle modules own every reservation release: the one cancel
 * (services/order-lifecycle.ts) and the OCO sibling cancel the fill runs
 * (services/open-order.ts; bracket legs hold no reservation). Their status
 * writes are deliberate.
 */
predicate inLifecycleService(File f) {
  MarketTrader::serverFile(f, "services/order-lifecycle.ts") or
  MarketTrader::serverFile(f, "services/open-order.ts")
}

/**
 * Holds if the update's where clause restricts the row to an open status:
 * a `'pending'`/`'working'` literal (`eq`, `inArray`, ...), a raw
 * sql`... IN ('working', 'pending')` fragment, or the shared `orderIsOpen()`
 * predicate (services/open-order.ts, both statuses), also through a local variable.
 */
predicate targetsOpenOrder(Business::DrizzleWrite w, string status) {
  status = ["pending", "working"] and
  exists(Expr cond |
    cond = w.getWhere().asExpr() or cond = w.getWhere().getALocalSource().asExpr()
  |
    exists(StringLiteral s | s.getParent*() = cond and s.getValue() = status)
    or
    exists(TemplateElement t |
      t.getParent*() = cond and t.getValue().matches("%'" + status + "'%")
    )
    or
    exists(CallExpr c | c.getParent*() = cond and c.getCalleeName() = "orderIsOpen")
  )
}

from Business::DrizzleWrite w, DataFlow::Node statusWrite, string statuses
where
  MarketTrader::isServerSrc(w.getFile()) and
  not inLifecycleService(w.getFile()) and
  w.getOp() = "update" and
  w.getTable() = "trades" and
  statusWrite = Business::payloadValue(w, "status") and
  statusWrite.getStringValue() = "cancelled" and
  targetsOpenOrder(w, _) and
  statuses = strictconcat(string s | targetsOpenOrder(w, s) | s, "/" order by s)
select statusWrite,
  "This sets a '" + statuses +
    "' trade to 'cancelled' directly, so only the reservation this code remembers to undo is released (e.g. a sell's reserved shares are never restored). Call cancelOpenOrder (services/order-lifecycle.ts) instead."
