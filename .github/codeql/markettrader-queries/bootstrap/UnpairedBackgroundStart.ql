/**
 * @name Background task started in buildApp without an onClose stop
 * @description Every worker, poller, heartbeat, broadcaster/engine start or setInterval in buildApp must be stopped from an onClose hook, or handed to a BackgroundWork registry that is, or app.close() leaves it running against a closed database.
 * @kind problem
 * @problem.severity warning
 * @id markettrader/unpaired-background-start
 * @tags correctness
 *       maintainability
 * @precision high
 */

import javascript
import lib.MarketTrader
import bootstrap.BootstrapLib

/** A start function whose returned handle is what gets stopped. */
bindingset[name]
predicate isHandleStarter(string name) {
  name.regexpMatch("start\\w*Worker|startPricePoller|startWsHeartbeat")
}

/**
 * Holds if `c` is `obj.start()` / `obj.startX()` on a local variable `obj`, which is
 * stopped through `obj` itself (not a handle-returning starter called as a method).
 */
predicate isStartMethod(DataFlow::CallNode c) {
  exists(string name | name = c.(DataFlow::MethodCallNode).getMethodName() |
    name.regexpMatch("start([A-Z]\\w*)?") and
    not isHandleStarter(name)
  ) and
  c.(DataFlow::MethodCallNode).getReceiver().asExpr() instanceof VarAccess
}

/** A call in `buildApp`, or in a function nested in it, that starts something running in the background. */
class BackgroundStart extends DataFlow::CallNode {
  Bootstrap::BuildApp app;

  BackgroundStart() {
    Bootstrap::containerWithin(this.getContainer(), app) and
    (
      isHandleStarter(this.getCalleeName())
      or
      this = DataFlow::globalVarRef("setInterval").getACall()
      or
      isStartMethod(this)
    )
  }

  /** The `buildApp` this start is written in. */
  Bootstrap::BuildApp getBuildApp() { result = app }

  /** The variable holding the handle that stops this start. */
  Variable getHandleVar() {
    // `obj.start()` is stopped through `obj`.
    isStartMethod(this) and
    result = this.(DataFlow::MethodCallNode).getReceiver().asExpr().(VarAccess).getVariable()
    or
    not isStartMethod(this) and
    exists(VariableDeclarator d |
      Bootstrap::stripAwait(d.getInit()) = this.asExpr() and
      result = d.getBindingPattern().(VarDecl).getVariable()
    )
    or
    not isStartMethod(this) and
    exists(AssignExpr a |
      Bootstrap::stripAwait(a.getRhs()) = this.asExpr() and
      result = a.getLhs().(VarRef).getVariable()
    )
  }

  string describe() {
    isStartMethod(this) and
    result =
      this.(DataFlow::MethodCallNode).getReceiver().asExpr().(VarAccess).getName() + "." +
        this.(DataFlow::MethodCallNode).getMethodName() + "()"
    or
    not isStartMethod(this) and
    result = this.getCalleeName() + "(...)"
  }
}

/** Holds if an onClose hook in the same function releases `v`. */
predicate stoppedOnClose(Variable v, Bootstrap::BuildApp f) {
  exists(Bootstrap::OnCloseHook hook, DataFlow::CallNode stop |
    hook.getEnclosingContainer+() = f and
    Bootstrap::containerWithin(stop.getContainer(), hook)
  |
    stop.(DataFlow::MethodCallNode).getMethodName() = Bootstrap::releaseMethod() and
    stop.(DataFlow::MethodCallNode).getReceiver().asExpr().(VarAccess).getVariable() = v
    or
    stop = DataFlow::globalVarRef(["clearInterval", "clearTimeout"]).getACall() and
    stop.getArgument(0).asExpr().(VarAccess).getVariable() = v
    or
    // A returned stop function invoked directly: `stopX()`.
    stop.getCalleeNode().asExpr().(VarAccess).getVariable() = v
  )
}

/**
 * A factory passed as `registry.add(name, factory)` where `registry` holds a
 * `new BackgroundWork(...)`. The registry calls the factory on its own `start()`
 * and stops what it returns on its own `stop()`; that `start()` is itself a
 * {@link BackgroundStart}, so an unstopped registry is reported there.
 */
class RegisteredFactory extends Function {
  RegisteredFactory() {
    exists(DataFlow::MethodCallNode add, Variable registry, VariableDeclarator d |
      add.getMethodName() = "add" and
      add.getArgument(1).getALocalSource().(DataFlow::FunctionNode).getFunction() = this and
      add.getReceiver().asExpr().(VarAccess).getVariable() = registry and
      d.getBindingPattern().(VarDecl).getVariable() = registry and
      d.getInit().getUnderlyingValue().(NewExpr).getCalleeName() = "BackgroundWork"
    )
  }
}

/** Holds if `e` is a value `f` returns (a `return` operand or an arrow's expression body). */
predicate returnedFrom(Expr e, Function f) { e = Bootstrap::stripAwait(f.getAReturnedExpr()) }

/** Holds if a function nested in `f` releases `v`: `v.stop()`, `clearInterval(v)` or `v()`. */
predicate releasedWithin(Variable v, Function f) {
  exists(DataFlow::CallNode stop | Bootstrap::containerWithin(stop.getContainer(), f) |
    stop.(DataFlow::MethodCallNode).getMethodName() = Bootstrap::releaseMethod() and
    stop.(DataFlow::MethodCallNode).getReceiver().asExpr().(VarAccess).getVariable() = v
    or
    stop = DataFlow::globalVarRef(["clearInterval", "clearTimeout"]).getACall() and
    stop.getArgument(0).asExpr().(VarAccess).getVariable() = v
    or
    stop.getCalleeNode().asExpr().(VarAccess).getVariable() = v
  )
}

/**
 * Holds if `s` runs inside a {@link RegisteredFactory} and that factory hands the
 * registry something that stops it: the start's own result, the handle it was
 * stored in, or a wrapper whose stop releases that handle.
 */
predicate ownedByRegistry(BackgroundStart s) {
  exists(RegisteredFactory f | Bootstrap::containerWithin(s.getContainer(), f) |
    returnedFrom(s.asExpr(), f)
    or
    exists(Variable v | v = s.getHandleVar() |
      returnedFrom(v.getAnAccess(), f) or releasedWithin(v, f)
    )
  )
}

from BackgroundStart s, string msg
where
  not ownedByRegistry(s) and
  not exists(s.getHandleVar()) and
  msg =
    s.describe() +
      " discards its handle, so it can never be stopped; return it from a BackgroundWork.add factory, or store it and stop it in app.addHook('onClose', ...)."
  or
  not ownedByRegistry(s) and
  exists(Variable v | v = s.getHandleVar() |
    not stoppedOnClose(v, s.getBuildApp()) and
    msg =
      s.describe() + " is never stopped: add app.addHook('onClose', ...) that stops/clears '" +
        v.getName() + "', or return a handle that stops it from a BackgroundWork.add factory."
  )
select s, msg
