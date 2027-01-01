import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the test-only `access_scope_fixtures` module.
 *
 * Preserves standard Data Exit table-json behavior for its fixture table; no GDPR tenant-return
 * projection (fictional supplier links, no personal data, see `privacy.ts`).
 */
export const dataExit: DataExitModuleDeclaration = {}

export default dataExit
