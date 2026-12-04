/**
 * @name Valuation adds open sell orders back
 * @description The shares of an open sell order never leave `portfolios` (they are counted in `quantity` and marked in `reserved_quantity`), so a valuation that also adds quantity * price for open orders counts those shares twice. Open orders contribute only the cash open buys hold (`reservedCash`).
 * @kind problem
 * @problem.severity warning
 * @id markettrader/valuation-adds-back-open-sells
 * @tags correctness
 *       maintainability
 * @precision high
 */

import javascript
import lib.MarketTrader
import business.BusinessLib

/** Holds if `e` is a query that filters trades to an open status. */
predicate openOrderQuery(Expr e) {
  exists(StringLiteral s | s.getParent+() = e and s.getValue() = ["pending", "working"]) and
  exists(PropAccess p | p.getParent+() = e |
    p.getPropertyName() = "status" and Business::namesTable(p.getBase(), "trades")
  )
}

/** Holds if `e` multiplies a share quantity: `row.quantity * x` or a destructured `quantity * x`. */
predicate pricesShares(Expr e) {
  exists(MulExpr m, Expr q |
    m = e.getUnderlyingValue() and
    q = m.getAnOperand().getUnderlyingValue()
  |
    q.(PropAccess).getPropertyName() = "quantity"
    or
    q.(VarAccess).getName() = "quantity"
  )
}

/**
 * A running total grown by quantity * price for each row of `rows`: a
 * `total += ...` in a `for...of` over it, or a `rows.reduce(...)` whose
 * callback adds such a product to the accumulator.
 */
predicate addsShareValueOver(Expr addition, VarAccess rows) {
  exists(ForOfStmt loop, AssignAddExpr add |
    rows = loop.getIterationDomain().getUnderlyingValue() and
    add.getParent+() = loop.getBody() and
    pricesShares(add.getRhs()) and
    addition = add
  )
  or
  exists(MethodCallExpr reduce, AddExpr plus |
    reduce.getMethodName() = "reduce" and
    rows = reduce.getReceiver().getUnderlyingValue() and
    plus.getParent+() = reduce.getArgument(0) and
    pricesShares(plus.getAnOperand()) and
    addition = plus
  )
}

from VarAccess rows, VariableDeclarator decl, Expr addition
where
  MarketTrader::isServerSrc(rows.getFile()) and
  decl.getBindingPattern().getAVariable() = rows.getVariable() and
  openOrderQuery(decl.getInit()) and
  addsShareValueOver(addition, rows)
select addition,
  "This adds quantity * price for the open orders fetched in $@. An open sell's shares are still in portfolios and already valued there, so this counts them twice. From open orders add only the reservedCash of buys (see loadPlayerPortfolio in services/portfolio.ts).",
  decl, "this query"
