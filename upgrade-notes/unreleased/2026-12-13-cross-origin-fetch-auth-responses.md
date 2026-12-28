---
pr: 12453
---

## Cross-origin 401/403 responses reach the caller unchanged (#12453)

`apiFetch` (and the global `window.fetch`, which `QueryProvider` routes through it) no longer treats a 401 or 403 from another origin as a staff-session problem. Such responses no longer trigger the session-refresh redirect, the access-denied flash, or an `UnauthorizedError`/`ForbiddenError`; the caller receives the original `Response`. Same-origin requests behave as before.

No action is needed unless your code relied on a thrown `UnauthorizedError`/`ForbiddenError` for a request to a third-party host. Check `response.status` instead.
