# Scoped Resource lookups

Resource comments, activities, tag assignments and undo must load a live parent in the authorized tenant and organization. The command passes a verified scope to `requireResourceInScope`. The lookup uses that scope both in the database filter and for decryption, then checks the returned record.

## Migration & Backward Compatibility

The legacy `requireResource(em, resourceId, message?)` export is deprecated with earliest-removal=0.14.0. Both call forms resolve the dispatcher's request, authenticate it and apply the existing organization selection and access checks. The optional 404 message is preserved. A missing request, missing identity, conflicting tenant or disallowed organization fails closed before reading a resource. Deleted resources return 404.

Callers outside the API dispatcher must provide an explicit, authorized scope. See the [migration instructions](../../upgrade-notes/unreleased/2026-12-27-resources-require-resource.md). The compatibility tests cover both legacy signatures, denied selections, missing context and cross-organization results.
