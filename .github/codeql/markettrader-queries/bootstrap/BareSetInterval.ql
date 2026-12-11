/**
 * @name Bare setInterval in server source
 * @description Server loops run on startIntervalWorker, registered through BackgroundWork, which never starts a tick while the last is running and waits for one in flight on shutdown. A bare setInterval does neither.
 * @kind problem
 * @problem.severity warning
 * @id markettrader/bare-set-interval
 * @tags correctness
 *       maintainability
 * @precision high
 */

import javascript
import lib.MarketTrader

/** A call to `setInterval`: the global, or the export of `timers` / `timers/promises`. */
class SetIntervalCall extends DataFlow::CallNode {
  SetIntervalCall() {
    this = DataFlow::globalVarRef("setInterval").getACall()
    or
    exists(string m | m = ["timers", "node:timers", "timers/promises", "node:timers/promises"] |
      this = API::moduleImport(m).getMember("setInterval").getACall()
    )
  }
}

from SetIntervalCall call
where
  MarketTrader::isServerSrc(call.getFile()) and
  // The runner itself, should it ever schedule with setInterval again.
  not MarketTrader::serverFile(call.getFile(), "workers/interval-worker.ts")
select call,
  "Bare setInterval: register the loop with app.backgroundWork.every(...) so its ticks never overlap and shutdown waits for the one in flight."
