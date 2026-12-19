---
'@markettrader/frontend': minor
'@markettrader/server': minor
'@markettrader/shared': minor
---

Support for 23/5 trading, which US exchanges started on December 6, 2026.

- The market status knows the night session (21:00–04:00 ET before a trading day) and the 20:00–21:00 pause, and the status pill names the session that is running: MARKET OPEN, PRE-MARKET, AFTER HOURS, NIGHT SESSION or MARKET CLOSED.
- With `MARKET_HOURS_INCLUDE_EXTENDED` on, pre-market and after-hours orders now fill at that session's own price instead of the last regular close. If the stock has not traded in the session yet, the order waits and its confirmation says so (or it is refused with `NO_SESSION_PRICE` when queueing is disabled).
- New option `MARKET_HOURS_INCLUDE_OVERNIGHT` (default off, set in `/admin/config`) opens the night session for trading. A night order fills only at a price printed that night. Yahoo publishes no night prices yet, so leave it off with the Yahoo provider.
- The quote view tags a price from outside the regular session and shows that session's move, and the 1D chart covers the sessions that count as open.
- Quotes keep working if Yahoo reports a market state the server does not know.
