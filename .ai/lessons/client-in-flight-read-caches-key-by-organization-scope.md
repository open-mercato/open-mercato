---
title: "Client in-flight read caches key by organization scope and sign-in"
modules: ["customers","ui","shared"]
areas: ["backend-ui","architecture"]
topics: ["caching","organization-scope","tenant-isolation","react-hooks","authentication"]
---

# Client in-flight read caches key by organization scope and sign-in

**Context**: The deal detail page (`deals/[id]/hooks/useDealData.ts`) shares one pending `GET /api/customers/deals/<id>` between components mounted at the same time, through a module-level map keyed by the request URL. CRM interaction recency (#7700) made that response carry viewer-dependent data (`lastContactedAt`, present only where the caller may read interactions in the record's organization). The final review found that a page mounted after an organization switch could receive the read started under the previous scope: same URL, different server answer. The next round found the same gap across a sign-in: login navigates on the client, so the map outlives the previous account.

**Problem and rules**:

- The server resolves the organization scope from the `om_selected_org` cookie and request headers, not from the URL. A URL alone never identifies a backend response, so a client dedupe cache, memo or in-flight map keyed only by URL can hand one scope's payload to another.
- Key such caches by `[url, getCurrentOrganizationScopeVersion(), readRequestOrganizationScope()]` from `@open-mercato/shared/lib/frontend/organizationEvents`. The version catches a switch in this tab; the cookie read catches a switch made in another tab. `useCurrencyDictionary` and `useDealClosure` follow the same pattern.
- Add the sign-in marker: `localStorage` `AUTH_IDENTITY_STORAGE_KEY` and `AUTH_IDENTITY_USER_STORAGE_KEY` from `@open-mercato/ui/backend/AuthSessionGuard`. Login writes the first through `notifyAuthIdentityChange()` before it navigates, and storage is shared by every tab, so the marker changes before any consumer mounts under the new account. Logout is a full document navigation and clears module state by itself.
- Test every source of change. Start a read, switch the scope (in-tab, then by rewriting the cookie as another tab would) or the sign-in marker, mount a second consumer, and assert two reads with the second consumer receiving the other scope's payload. Run the test with the old key to see it fail; a test that times out instead of failing hides the regression.
