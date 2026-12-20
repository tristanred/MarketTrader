---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

The server now logs one record per request instead of two. "request completed" carries the request (method, URL, matched route, client address, and the user id when signed in) beside the status, response size and duration; the separate "incoming request" record is gone, as is the "Route … not found" line. A WebSocket connection is logged once, as "websocket upgrade". In `pnpm dev` each record prints as one line, and a request as colored columns. Set `LOG_VERBOSE=true` to get the previous two records per request and the multi-line development output back. No deployment change is needed, but anything that searches the logs for "incoming request" will find nothing unless `LOG_VERBOSE` is on.
