---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

Every dependency is on its newest minor, and these are on a new major: Vite 8, Vitest 5, ESLint 10, TypeScript 6, the OpenTelemetry JS SDK 3, zod 4 on the server, Lightweight Charts 5, `@fastify/cors` 11, `@fastify/rate-limit` 11, tsup 9, jsdom 31 and lucide-react 1. What changes outside the build:

- A WebSocket client that sends an oversized or malformed frame is closed with the code that says so (1009 for a frame over the size limit), and the server logs it at debug level. After the `@fastify/websocket` update it would otherwise have been cut off with 1006 and logged as an error each time.
- The price chart shows TradingView's attribution logo in its corner, which Lightweight Charts 5 draws by default.
- A request the API refuses as invalid gets the same status and names the same fields, in zod 4's wording ("Too small: expected number to be >=1"). An integer too large to be exact is now refused as invalid.

The end-to-end suite now covers the price chart: candles, line and area, the volume bars, and a player's trade markers and average-cost line.
