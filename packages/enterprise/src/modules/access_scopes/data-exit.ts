import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Enterprise `access_scopes` module.
 *
 * Preserves standard Data Exit table-json behavior: the tenant's access scope configuration
 * (grants, dimensions, visibility and field policies, reporting lines and caps, record
 * assignments and shares) is exported like any other tenant table. No custom strategies,
 * no tenant-shared opt-in and no exclusions.
 *
 * GDPR tenant return: no entity is projected. These tables are authorization configuration
 * keyed by ids (see `privacy.ts`), not personal data the tenant hands back.
 */
export const dataExit: DataExitModuleDeclaration = {}

export default dataExit
