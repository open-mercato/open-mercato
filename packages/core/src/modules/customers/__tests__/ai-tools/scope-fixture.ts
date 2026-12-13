import type { AiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/aiToolScope'),
  async resolveAiToolScope(ctx: {
    tenantId: string | null
    organizationId: string | null
    allowedOrganizationIds?: string[]
  }): Promise<AiToolScope> {
    const { tenantId, organizationId } = ctx
    if (!tenantId) throw new Error('[internal] Tenant context is required for AI tools')
    const organizationIds = organizationId ? [organizationId] : ctx.allowedOrganizationIds
    return {
      tenantId,
      organizationId,
      organizationIds,
      denyAll: organizationIds?.length === 0,
      where: { tenantId, ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}) },
    }
  },
}))
