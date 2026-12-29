---
pr: 14305
---

## Cache statistics no longer return raw cache keys (#13963)

**Behaviour change (no database migration, response shape unchanged).**

- `GET /api/configs/cache` and the `stats` object returned by `POST /api/configs/cache` (`purgeAll`, `purgeSegment`) now always return `keys: []` for every segment. Raw CRUD cache keys embed the cached request's query string, the caller's user id and organization scope, so returning them let a cache admin limited to one organization read search terms typed in other organizations of the tenant.
- `segment`, `resource`, `method`, `path`, `keyCount` and `totalKeys` are unchanged.
- `collectCrudCacheStats` in `@open-mercato/shared/lib/crud/cache-stats` still returns keys for in-process callers (CLI, tests); the new `redactCrudCacheStatsKeys(stats)` helper strips them before stats leave the server.
- **Action:** if a custom client read `segments[].keys` from the API, switch to `keyCount`. Operators who need individual keys can use the `mercato configs cache` CLI.
