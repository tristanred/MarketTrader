/**
 * @name WebSocket listener attached after an await
 * @description A WebSocket route handler, and any function it hands its socket to, must attach the socket's `close`, `error` and `message` listeners before its first `await`; `close` fires exactly once, so a listener added after a suspension point misses a peer that left during it, leaking the registry entry and dropping the client's first `subscribe`.
 * @kind problem
 * @problem.severity warning
 * @id markettrader/ws-listener-after-await
 * @tags correctness
 *       maintainability
 * @precision high
 */

import javascript
import lib.MarketTrader
import WsAuthLib

/** A point at which the handler can suspend: `await`, `yield`, or `for await`. */
class SuspensionPoint extends ControlFlowNode {
  SuspensionPoint() {
    this instanceof AwaitExpr
    or
    this instanceof YieldExpr
    or
    isForAwait(this)
  }
}

/**
 * Holds if `f` is a `for await` loop. `ForOfStmt.isAwait()` is not populated
 * for TypeScript sources, so the `await` token after `for` is checked as well.
 */
predicate isForAwait(ForOfStmt f) {
  f.isAwait()
  or
  f.getFirstToken().getNextToken().getValue() = "await"
}

/** A suspension point directly in the body of a socket-receiving function. */
SuspensionPoint receiverSuspension(WsAuth::SocketReceiver f) { result.getContainer() = f }

/**
 * The control-flow node at which `s` suspends. A `for await` statement is not
 * itself on the CFG, so its iterated expression stands in for it.
 */
ControlFlowNode suspendsAt(SuspensionPoint s) {
  result = s and not s instanceof ForOfStmt
  or
  result = s.(ForOfStmt).getIterationDomain()
}

/** Control-flow nodes reachable from a suspension point of a socket-receiving function. */
ControlFlowNode reachableAfter(SuspensionPoint s) {
  s = receiverSuspension(_) and result = suspendsAt(s).getASuccessor()
  or
  result = reachableAfter(s).getASuccessor()
}

/** Holds if `f` attaches a lifecycle listener to its socket parameter directly in its body. */
predicate attachesLifecycleListener(WsAuth::SocketReceiver f) {
  exists(WsAuth::ListenerAttach attach |
    attach.getEvent() = ["close", "error", "message"] and
    attach.getContainer() = f and
    attach.getReceiver().getALocalSource() = f.getSocketParam()
  )
}

/**
 * A late step in `f`: a lifecycle listener attached to its socket, or a call
 * handing the socket to a function that attaches them itself.
 */
predicate lateStep(WsAuth::SocketReceiver f, DataFlow::Node step, string what) {
  exists(WsAuth::ListenerAttach attach | attach = step |
    attach.getEvent() = ["close", "error", "message"] and
    attach.getContainer() = f and
    attach.getReceiver().getALocalSource() = f.getSocketParam() and
    what = "The '" + attach.getEvent() + "' listener is attached"
  )
  or
  exists(DataFlow::InvokeNode call, WsAuth::SocketReceiver callee |
    call = step and
    call.getContainer() = f and
    call.getAnArgument().getALocalSource() = f.getSocketParam() and
    callee = call.getACallee() and
    callee != f and
    attachesLifecycleListener(callee) and
    what = "The socket is handed to a function that attaches its listeners"
  )
}

from WsAuth::SocketReceiver f, DataFlow::Node step, string what, SuspensionPoint first
where
  MarketTrader::isServerSrc(f.getFile()) and
  lateStep(f, step, what) and
  first =
    min(SuspensionPoint s, Location l |
      s = receiverSuspension(f) and
      step.asExpr() = reachableAfter(s) and
      l = s.getLocation()
    |
      s order by l.getStartLine(), l.getStartColumn()
    )
select step,
  what +
    " after $@; attach every close/error/message listener before the handler's first await so a peer that disconnects meanwhile is still observed.",
  first, "this await"
