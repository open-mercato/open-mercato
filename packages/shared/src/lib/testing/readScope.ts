import type { ReadScope, ReadScopeData } from '../auth/readScope'
import { unsafeCreateReadScope } from '../auth/readScopeUnsafe'

/**
 * Builds a `ReadScope` for tests. Import it from test code only, via
 * `@open-mercato/shared/lib/testing/readScope`; it is deliberately not re-exported from the
 * `lib/testing` barrel, and the `read-scope-constructors` repo-wide guard enforces both rules.
 */
export function testScope(data: ReadScopeData): ReadScope {
  return unsafeCreateReadScope(data)
}
