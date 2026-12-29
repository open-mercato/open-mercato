# Search organization read scope

Issue [#11048](https://github.com/open-mercato/open-mercato/issues/11048)

With a parent organization selected, backend search and the AI search tools use the directory resolver's read scope. A finite scope uses `filterIds` so eligible descendants participate in the same search. An explicitly empty scope or a tenant mismatch produces an empty response.

The existing organization ACL loader projects the caller's grants into the read scope. Each result must pass the entity's view policy in its organization. Direct record reads and aggregates narrow the query to the organizations granting the entity's view permissions, then apply the existing record visibility policy before returning data or counts. AI tool entry permissions and the authenticated tool context continue to apply.

## Migration & Backward Compatibility

The HTTP routes, tool schemas, search service options, and response shapes remain compatible. The AI transport supplies its existing authenticated organization context. No data migration or configuration changes are required.

## Verification

- Both HTTP routes return rows in readable descendants and suppress rows from unrelated or feature-restricted organizations. A mismatched tenant produces no search.
- The AI query and record-context tools can find a readable descendant. Unrelated or feature-restricted hits produce no result or citation.
- Direct AI reads and aggregates send the authorized organization list to the query engine and exclude records rejected by the existing visibility hook.

## Changelog

- 2026-12-20 — Apply the canonical organization read scope to backend search and AI search reads.
