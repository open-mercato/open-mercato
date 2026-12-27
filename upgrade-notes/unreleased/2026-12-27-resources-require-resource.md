---
pr: 14413
spec: .ai/specs/2026-12-27-resources-scoped-lookup.md
---

## Migrate resource lookups to an explicit scope (#14413)

`requireResource(em, id, message?)` remains available until at least 0.14.0. It uses the dispatcher's verified tenant and organization for API requests, excludes deleted resources and honors the optional message for a missing resource. It returns 403 when it cannot establish a trusted scope.

For workers and CLI jobs, bind the job's authorized command context once at the entry point. The existing consumer can keep calling either legacy form. Use an authenticated principal or a trusted system actor with a tenant and selected organization. Never derive system privileges from job input.

```ts
import { runWithResourceLookupScope } from '@open-mercato/core/modules/resources/commands/shared'

await runWithResourceLookupScope(ctx, () => existingConsumer(em, id))
```

New code can import `requireResourceInScope` from the same path and pass `(em, id, await ensureResourceScope(ctx, target), message?)` with the authorized tenant and organization. No database migration is needed.

Existing subscribers to `resources.resource_tag_assignment.updated` continue receiving assignment and removal notifications, including replay. When switching to `.created` and `.deleted`, unsubscribe from `.updated` to avoid duplicate processing.
