import { normalizeReadScopeData, type ReadScope, type ReadScopeData } from './readScope'

/**
 * Low-level `ReadScope` constructor. Only `core/directory/utils/readScope.ts` (the request
 * resolver) and `shared/lib/testing/readScope.ts` (`testScope`) may import it; the
 * `read-scope-constructors` repo-wide guard enforces that allowlist.
 */
export function unsafeCreateReadScope(data: ReadScopeData): ReadScope {
  return normalizeReadScopeData(data) as ReadScope
}
