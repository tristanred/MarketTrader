---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

On SQLite, the server now closes the database connection of every transaction. Before, each one stayed open until the garbage collector reached it, and on Windows that crashed the process at random. A write that follows a refused one (`SQLITE_BUSY`) is now saved; before, it could be reported as done and then dropped. `SQLITE_BUSY_TIMEOUT_MS` now does what it says for the whole life of the process: a write waits that long for another process that is writing the same file (for example `pnpm seed:history`). Two writes inside the server still never wait for each other. PostgreSQL deployments are not affected. No configuration or deployment change is needed.
