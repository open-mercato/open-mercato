# Validate the shared fallback quota

Finish [PR #12688](https://github.com/open-mercato/open-mercato/pull/12688) for [issue #10195](https://github.com/open-mercato/open-mercato/issues/10195). The implementation preserves both the identifier quota and the endpoint-wide quota when a trusted client address is unavailable.

The dedicated production-mode fixture uses a two-attempt quota. Its usual readiness probes send three staff login requests before TC-AUTH-016 starts. The fixture can check infrastructure and render readiness without logging in, then exercise staff and portal authentication through its existing assertions. The ordinary integration readiness checks and runtime rate limit remain in place.

## Progress

### Phase 1 — Restore quota enforcement

- [x] 1.1 Restore the quota and cover the isolated fallback path — 22a91b207f
- [x] 1.2 Align outage tests with shared enforcement — 1a6b2d6cf6

### Phase 2 — Verify the dedicated fixture

- [x] 2.1 Preserve the fixture's quota during readiness and cover successful and degraded infrastructure responses — fa7cdb9d29
- [ ] 2.2 Verify the dedicated staff and portal login cases in hosted CI and obtain a current-head review
