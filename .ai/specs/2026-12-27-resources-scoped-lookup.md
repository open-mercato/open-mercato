# Scoped Resource lookups

Resource comments, activities, tag assignments and undo must load a live parent in the authorized tenant and organization. The command passes a verified scope to `requireResourceInScope`. The lookup uses that scope both in the database filter and for decryption, then checks the returned record.

## Migration & Backward Compatibility

The legacy `requireResource(em, resourceId, message?)` export is deprecated with earliest-removal=0.14.0. Both call forms reuse the dispatcher's container, trusted identity and organization selection. Concurrent lookups share a pending scope resolution within the same request. The optional 404 message is preserved. A missing identity, conflicting tenant or disallowed organization fails closed before reading a resource. Deleted resources return 404.

Workers and CLI commands can bind a trusted command context around an existing consumer with `runWithResourceLookupScope(ctx, run)`. This requires an authenticated actor or an explicit system actor with a tenant and selected organization. The job scope cannot replace a dispatched request. It expires on return, including for callbacks that outlive the job. The compatibility tests cover both legacy signatures, concurrent jobs, detached work, denied selections, missing context and cross-organization results. See the [migration instructions](../../upgrade-notes/unreleased/2026-12-27-resources-require-resource.md).

Resource tag assignments continue to publish the scoped `resources.resource_tag_assignment.updated` event during the compatibility window, including on replay. Actual changes also publish the corresponding `.created` or `.deleted` event. Subscribers should use either the legacy update or the specific lifecycle events to avoid processing a change twice.
