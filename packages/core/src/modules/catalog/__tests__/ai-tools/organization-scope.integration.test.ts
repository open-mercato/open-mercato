import { asValue, createContainer } from 'awilix'
import { executeTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-executor'
import { registerMcpTool, unregisterMcpTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { categoriesAiTools } from '../../ai-tools/categories-pack'
import { CatalogProductCategory } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/toggles'),
  isTenantDataEncryptionEnabled: () => false,
}))

const TENANT = '20000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '20000000-0000-4000-8000-000000000002'
const ORG_A = '10000000-0000-4000-8000-000000000001'
const ORG_B = '10000000-0000-4000-8000-000000000002'
const OTHER_ORG = '10000000-0000-4000-8000-000000000003'
const TOOL_NAME = 'catalog.list_categories'
const REQUIRED_FEATURE = 'catalog.categories.view'

const organizations = [
  { id: ORG_A, tenantId: TENANT, ancestorIds: [], descendantIds: [] },
  { id: ORG_B, tenantId: TENANT, ancestorIds: [], descendantIds: [] },
  { id: OTHER_ORG, tenantId: OTHER_TENANT, ancestorIds: [], descendantIds: [] },
]
const categories = organizations.map(({ id, tenantId }) => ({
  id,
  organizationId: id,
  tenantId,
  name: 'Test category',
  isActive: true,
}))

type OrganizationFilter = { tenant?: string; id?: { $in: string[] } }
type CategoryFilter = { tenantId?: string; organizationId?: string | { $in: string[] } }

function matchingCategories(where: CategoryFilter) {
  const filter = where.organizationId
  return categories.filter((row) => (
    (!where.tenantId || row.tenantId === where.tenantId)
    && (!filter || (typeof filter === 'string' ? row.organizationId === filter : filter.$in.includes(row.organizationId)))
  ))
}

describe('catalog category organization scope through AI tool dispatch', () => {
  beforeAll(() => {
    const tool = categoriesAiTools.find((entry) => entry.name === TOOL_NAME)
    if (!tool) throw new Error(`Missing tool ${TOOL_NAME}`)
    registerMcpTool(tool)
  })

  afterAll(() => unregisterMcpTool(TOOL_NAME))

  it.each([
    { role: 'tenant-wide CRM and organization-scoped catalog roles', unrestricted: false, expectedIds: [ORG_A] },
    { role: 'tenant-wide catalog role', unrestricted: true, expectedIds: [ORG_A, ORG_B] },
  ])('applies $role with no organization selected', async ({ unrestricted, expectedIds }) => {
    const userId = '30000000-0000-4000-8000-000000000001'
    const features = [REQUIRED_FEATURE, 'customers.people.view']
    const rbacService = {
      loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: false, features, organizations: null }),
      resolveFeatureOrganizationAccess: jest.fn().mockResolvedValue({
        unrestricted,
        filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates
          .filter(({ id }) => unrestricted || id === ORG_A)
          .map(({ id }) => id),
      }),
    }
    const em = {
      async find(entity: unknown, where: OrganizationFilter & CategoryFilter) {
        if (entity === Organization) return organizations.filter((row) => (
          (!where.tenant || row.tenantId === where.tenant) && (where.id?.$in.includes(row.id) ?? true)
        ))
        if (entity === CatalogProductCategory) return matchingCategories(where)
        throw new Error(`Unexpected entity ${String(entity)}`)
      },
      async count(entity: unknown, where: CategoryFilter) {
        if (entity === CatalogProductCategory) return matchingCategories(where).length
        throw new Error(`Unexpected entity ${String(entity)}`)
      },
    }
    const container = createContainer().register({ em: asValue(em), rbacService: asValue(rbacService) })

    const result = await executeTool(TOOL_NAME, {}, {
      container,
      tenantId: TENANT,
      organizationId: null,
      userId,
      userFeatures: features,
      isSuperAdmin: false,
    })

    expect(rbacService.resolveFeatureOrganizationAccess).toHaveBeenCalledWith(userId, [REQUIRED_FEATURE], { tenantId: TENANT })
    expect(result).toMatchObject({
      success: true,
      result: {
        items: expectedIds.map((id) => expect.objectContaining({ id })),
        total: expectedIds.length,
      },
    })
  })
})
