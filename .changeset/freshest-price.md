---
'@markettrader/frontend': patch
'@markettrader/server': patch
'@markettrader/shared': patch
---

While the live connection is reconnecting, prices no longer stay stuck on the last live value if a newer price has been fetched since.
