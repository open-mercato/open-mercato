---
title: "Hand-written custom routes resolve org scope via `resolveOrganizationScopeForRequest`, not `auth.orgId`"
modules: ["eudr","directory","customers","audit_logs"]
areas: ["architecture","module-data"]
topics: ["data-scoping","access-control","request-context","testing"]
---

# Hand-written custom routes resolve org scope via `resolveOrganizationScopeForRequest`, not `auth.orgId`

**Context**: The eudr export route filtered by `auth.orgId` while the dispatcher authorizes against the selected organization; for multi-org users the two disagree (false 404s / wrong-org reads) (2026-07-06 cross-model review blocker).

**Rule**: Custom GET/action routes that query org-scoped entities must resolve `resolveOrganizationScopeForRequest({ container, auth, request })` (directory module) and filter `organizationId: { $in: scope.filterIds }` when `filterIds` is an array (null = unrestricted within tenant), like `customers/api/people/[id]/route.ts`.

**Applies to**: every hand-written route outside `makeCrudRoute` that queries tenant/org-scoped tables.


**Replay-context reuse correction (#14782, `f4f66b73b8`)**: Preserve an explicit `scope.selectedId === null`: it means the user chose All organizations. Only `undefined` means the selection is absent and may use a fallback. `resolveFeatureCheckContext().organizationId` can contain the home organization for feature evaluation while `scope.selectedId` remains null; copying the resolved scope into a command runtime context must retain that null instead of applying `scope.selectedId ?? organizationId`. When sharing an already-resolved request context, carry its selection semantics along with its organization filters.

Cover undo and redo with a multi-organization actor, a null selected ID, two allowed/filter IDs, and a feature-check organization that falls back to the home organization. Assert the actual command context still receives `selectedOrganizationId: null` and both allowed organizations.
