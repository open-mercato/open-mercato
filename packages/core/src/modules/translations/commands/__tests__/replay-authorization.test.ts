import { commandRegistry, evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext, CommandUndoLogEntry, ReplayRbacService } from '@open-mercato/shared/lib/commands'
import '@open-mercato/core/modules/translations/commands/translations'

const classifyRecordsEntityMock = jest.fn()
const getTranslatableFieldsMock = jest.fn()
const assertEntityAclForRequestMock = jest.fn()

jest.mock('@open-mercato/core/modules/entities/lib/entityClassification', () => ({
  classifyRecordsEntity: (...args: unknown[]) => classifyRecordsEntityMock(...args),
}))

jest.mock('@open-mercato/shared/lib/localization/translatable-fields', () => ({
  getTranslatableFields: (...args: unknown[]) => getTranslatableFieldsMock(...args),
  getTranslatableFieldExpander: () => undefined,
}))

jest.mock('@open-mercato/core/modules/entities/lib/entityAcl', () => ({
  ...jest.requireActual('@open-mercato/core/modules/entities/lib/entityAcl'),
  assertEntityAclForRequest: (...args: unknown[]) => assertEntityAclForRequestMock(...args),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const ROW_ID = '44444444-4444-4444-8444-444444444444'
const ENTITY_ID = '55555555-5555-4555-8555-555555555555'

function makeRbac(granted: string[]): ReplayRbacService {
  return {
    userHasAllFeatures: jest.fn(async (_sub, required) => required.every((f) => granted.includes(f))),
    userHasAllFeaturesWithEntityManager: jest.fn(async (_em, _sub, required) => required.every((f) => granted.includes(f))),
    resolveFeatureOrganizationAccess: jest.fn(async (_sub, required) => ({
      unrestricted: required.every((f) => granted.includes(f)),
      filterOrganizationIds: () => [],
    })),
    resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async (_em, _sub, required) => ({
      unrestricted: required.every((f) => granted.includes(f)),
      filterOrganizationIds: () => [],
    })),
  }
}

function makeCtx(granted: string[]): CommandRuntimeContext {
  const rbacService = makeRbac(granted)
  const em = { findOne: jest.fn() }
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'rbacService') return rbacService
        if (name === 'em') return em
        throw new Error(`Unexpected resolve(${name})`)
      },
    } as never,
    auth: {
      sub: USER_ID,
      tenantId: TENANT_A,
      orgId: ORG_A,
      isSuperAdmin: false,
    } as never,
    organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
    selectedOrganizationId: ORG_A,
    organizationIds: [ORG_A],
  }
}

describe('translations replay authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getTranslatableFieldsMock.mockReturnValue(['name'])
    classifyRecordsEntityMock.mockResolvedValue({ kind: 'system', restricted: false })
    assertEntityAclForRequestMock.mockResolvedValue(undefined)
  })

  it.each(['translations.translation.save', 'translations.translation.delete'])(
    '%s denies replay when caller holds translations.manage but lacks target-entity manage feature',
    async (commandId) => {
      const handler = commandRegistry.get(commandId)!
      expect(handler).toBeDefined()
      const snapshot = {
        id: ROW_ID,
        entityType: 'wms:warehouse',
        entityId: ENTITY_ID,
        translations: { en: { name: 'Main' } },
        organizationId: ORG_A,
        tenantId: TENANT_A,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: ROW_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: USER_ID,
        commandPayload: {
          undo: { before: snapshot, after: snapshot },
          __redoInput: {
            entityType: 'wms:warehouse',
            entityId: ENTITY_ID,
            translations: { en: { name: 'Main' } },
            organizationId: ORG_A,
            tenantId: TENANT_A,
          },
        },
      }

      const translationsOnlyCtx = makeCtx(['translations.manage'])
      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: logEntry.commandPayload,
          ctx: translationsOnlyCtx,
          logEntry,
        }),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        handler.authorizeReplay!({
          operation: 'redo',
          input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
          ctx: translationsOnlyCtx,
          logEntry,
        }),
      ).rejects.toMatchObject({ status: 403 })

      const fullAccessCtx = makeCtx(['translations.manage', 'wms.manage_warehouses'])
      const evalAllowed = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: fullAccessCtx,
        em: fullAccessCtx.container.resolve('em'),
      })
      expect(evalAllowed.allowed).toBe(true)
      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: logEntry.commandPayload,
          ctx: fullAccessCtx,
          logEntry,
        }),
      ).resolves.toBeUndefined()
    },
  )

  it.each([
    { entityType: 'catalog:catalog_product', requiredFeature: 'catalog.products.manage' },
    { entityType: 'customers:customer_company_profile', requiredFeature: 'customers.companies.manage' },
    { entityType: 'sales:sales_order', requiredFeature: 'sales.orders.manage' },
  ])(
    'denies tenant-wide replay for non-map entity $entityType when entity feature is org-restricted and allows when unrestricted',
    async ({ entityType, requiredFeature }) => {
      const handler = commandRegistry.get('translations.translation.save')!
      const snapshot = {
        id: ROW_ID,
        entityType,
        entityId: ENTITY_ID,
        translations: { en: { name: 'Translated' } },
        organizationId: null,
        tenantId: TENANT_A,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: ROW_ID,
        tenantId: TENANT_A,
        organizationId: null,
        actorUserId: USER_ID,
        commandPayload: {
          undo: { before: snapshot, after: snapshot },
          __redoInput: {
            entityType,
            entityId: ENTITY_ID,
            translations: { en: { name: 'Translated' } },
            organizationId: null,
            tenantId: TENANT_A,
          },
        },
      }

      const makeTenantWideCtx = (entityUnrestricted: boolean): CommandRuntimeContext => {
        const rbacService: ReplayRbacService & {
          resolveFeatureOrganizationAccess: jest.Mock
          userHasAllFeatures: jest.Mock
        } = {
          // Intentionally returns true even for org-restricted user (simulating aclAllowsOrganizationScope(acl, null))
          userHasAllFeatures: jest.fn(async () => true),
          userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
          resolveFeatureOrganizationAccess: jest.fn(async () => ({
            unrestricted: true,
            filterOrganizationIds: () => [],
          })),
          resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async (_em, _sub, required: string[]) => ({
            unrestricted: required.every((f) => f === 'translations.manage' || (f === requiredFeature && entityUnrestricted)),
            filterOrganizationIds: () => [ORG_A],
          })),
        }
        const em = { findOne: jest.fn() }
        return {
          container: {
            resolve: (name: string) => {
              if (name === 'rbacService') return rbacService
              if (name === 'em') return em
              throw new Error(`Unexpected resolve(${name})`)
            },
          } as never,
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: null, isSuperAdmin: false } as never,
          organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          selectedOrganizationId: null,
          organizationIds: null,
        }
      }

      const restrictedCtx = makeTenantWideCtx(false)
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: restrictedCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        handler.authorizeReplay!({
          operation: 'redo',
          input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
          ctx: restrictedCtx,
          logEntry,
        }),
      ).rejects.toMatchObject({ status: 403 })
      expect(assertEntityAclForRequestMock).not.toHaveBeenCalled()

      const unrestrictedCtx = makeTenantWideCtx(true)
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: unrestrictedCtx, logEntry }),
      ).resolves.toBeUndefined()
      await expect(
        handler.authorizeReplay!({
          operation: 'redo',
          input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
          ctx: unrestrictedCtx,
          logEntry,
        }),
      ).resolves.toBeUndefined()
    },
  )

  it('denies tenant-wide replay for restricted custom entity when per-entity feature is org-restricted and allows when unrestricted', async () => {
    const entityType = 'acme:secret_widget'
    classifyRecordsEntityMock.mockResolvedValue({ kind: 'custom', restricted: true })
    const handler = commandRegistry.get('translations.translation.save')!
    const snapshot = {
      id: ROW_ID,
      entityType,
      entityId: ENTITY_ID,
      translations: { en: { name: 'Secret' } },
      organizationId: null,
      tenantId: TENANT_A,
    }
    const logEntry: CommandUndoLogEntry = {
      resourceId: ROW_ID,
      tenantId: TENANT_A,
      organizationId: null,
      actorUserId: USER_ID,
      commandPayload: {
        undo: { before: snapshot, after: snapshot },
        __redoInput: {
          entityType,
          entityId: ENTITY_ID,
          translations: { en: { name: 'Secret' } },
          organizationId: null,
          tenantId: TENANT_A,
        },
      },
    }

    const buildCustomCtx = (unrestrictedFeatures: string[]): CommandRuntimeContext => {
      const rbacService: ReplayRbacService = {
        userHasAllFeatures: jest.fn(async () => true),
        userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
        resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async (_em, _sub, required: string[]) => ({
          unrestricted: required.every((f) => unrestrictedFeatures.includes(f)),
          filterOrganizationIds: () => [ORG_A],
        })),
      }
      const em = { findOne: jest.fn() }
      return {
        container: {
          resolve: (name: string) => {
            if (name === 'rbacService') return rbacService
            if (name === 'em') return em
            throw new Error(`Unexpected resolve(${name})`)
          },
        } as never,
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: null, isSuperAdmin: false } as never,
        organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
        selectedOrganizationId: null,
        organizationIds: null,
      }
    }

    // Coarse entities.records.manage is unrestricted, but per-entity feature is org-restricted -> 403
    const missingPerEntityCtx = buildCustomCtx(['translations.manage', 'entities.records.manage'])
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: missingPerEntityCtx, logEntry }),
    ).rejects.toMatchObject({ status: 403 })

    // Both coarse and synthesized per-entity features unrestricted -> allowed
    const fullCustomCtx = buildCustomCtx([
      'translations.manage',
      'entities.records.manage',
      `entities.records.${entityType}.manage`,
    ])
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: fullCustomCtx, logEntry }),
    ).resolves.toBeUndefined()
  })

  it.each(['directory:tenant', 'unmapped_mod:custom_thing'])(
    'requires live superadmin via loadAclWithEntityManager for platformOnly or unmapped entity %s',
    async (entityType) => {
      const handler = commandRegistry.get('translations.translation.save')!
      const snapshot = {
        id: ROW_ID,
        entityType,
        entityId: ENTITY_ID,
        translations: { en: { name: 'Name' } },
        organizationId: null,
        tenantId: TENANT_A,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: ROW_ID,
        tenantId: TENANT_A,
        organizationId: null,
        actorUserId: USER_ID,
        commandPayload: { undo: { before: snapshot, after: snapshot } },
      }

      const loadAclWithEntityManager = jest.fn()
      const loadAcl = jest.fn(async () => ({ isSuperAdmin: true, features: ['*'], organizations: null }))
      const rbacService = {
        loadAclWithEntityManager,
        loadAcl,
        userHasAllFeatures: jest.fn(async () => true),
        userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
        resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
          unrestricted: true,
          filterOrganizationIds: () => [],
        })),
      }
      const em = { findOne: jest.fn() }
      const ctx: CommandRuntimeContext = {
        container: {
          resolve: (name: string) => {
            if (name === 'rbacService') return rbacService
            if (name === 'em') return em
            throw new Error(`Unexpected resolve(${name})`)
          },
        } as never,
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: null, isSuperAdmin: true } as never,
        organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
        selectedOrganizationId: null,
        organizationIds: null,
      }

      // Live EM says not superadmin while cached loadAcl says superadmin -> denied
      loadAclWithEntityManager.mockResolvedValueOnce({ isSuperAdmin: false, features: ['*'], organizations: null })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      expect(loadAclWithEntityManager).toHaveBeenCalledWith(em, USER_ID, {
        tenantId: TENANT_A,
        organizationId: null,
        tenantWide: true,
      })
      expect(loadAcl).not.toHaveBeenCalled()

      // Live EM confirms superadmin -> allowed
      loadAclWithEntityManager.mockResolvedValueOnce({ isSuperAdmin: true, features: ['*'], organizations: null })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx, logEntry }),
      ).resolves.toBeUndefined()
    },
  )

  it('prefers live EM-bound RBAC methods over stale cached methods for both org-scoped and tenant-wide checks', async () => {
    const handler = commandRegistry.get('translations.translation.save')!

    // 1. Org-scoped: userHasAllFeaturesWithEntityManager denies while cached userHasAllFeatures allows
    const orgSnapshot = {
      id: ROW_ID,
      entityType: 'wms:warehouse',
      entityId: ENTITY_ID,
      translations: { en: { name: 'Main' } },
      organizationId: ORG_A,
      tenantId: TENANT_A,
    }
    const orgLog: CommandUndoLogEntry = {
      resourceId: ROW_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      actorUserId: USER_ID,
      commandPayload: { undo: { before: orgSnapshot, after: orgSnapshot } },
    }
    const orgRbac = {
      userHasAllFeatures: jest.fn(async () => true),
      userHasAllFeaturesWithEntityManager: jest.fn(async () => false),
    }
    const orgEm = { findOne: jest.fn() }
    const orgCtx: CommandRuntimeContext = {
      container: {
        resolve: (name: string) => (name === 'rbacService' ? orgRbac : orgEm),
      } as never,
      auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false } as never,
      organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
      selectedOrganizationId: ORG_A,
      organizationIds: [ORG_A],
    }
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: orgLog.commandPayload, ctx: orgCtx, logEntry: orgLog }),
    ).rejects.toMatchObject({ status: 403 })
    expect(orgRbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      orgEm,
      USER_ID,
      ['wms.manage_warehouses'],
      { tenantId: TENANT_A, organizationId: ORG_A },
    )
    expect(orgRbac.userHasAllFeatures).not.toHaveBeenCalled()

    // 2. Tenant-wide: resolveFeatureOrganizationAccessWithEntityManager denies while cached resolveFeatureOrganizationAccess allows
    const tenantWideSnapshot = {
      ...orgSnapshot,
      organizationId: null,
    }
    const tenantWideLog: CommandUndoLogEntry = {
      resourceId: ROW_ID,
      tenantId: TENANT_A,
      organizationId: null,
      actorUserId: USER_ID,
      commandPayload: { undo: { before: tenantWideSnapshot, after: tenantWideSnapshot } },
    }
    const twRbac = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: true, filterOrganizationIds: () => [] })),
      resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: () => [ORG_A],
      })),
      userHasAllFeatures: jest.fn(async () => true),
      userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
    }
    const twEm = { findOne: jest.fn() }
    const twCtx: CommandRuntimeContext = {
      container: {
        resolve: (name: string) => (name === 'rbacService' ? twRbac : twEm),
      } as never,
      auth: { sub: USER_ID, tenantId: TENANT_A, orgId: null, isSuperAdmin: false } as never,
      organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
      selectedOrganizationId: null,
      organizationIds: null,
    }
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: tenantWideLog.commandPayload, ctx: twCtx, logEntry: tenantWideLog }),
    ).rejects.toMatchObject({ status: 403 })
    expect(twRbac.resolveFeatureOrganizationAccessWithEntityManager).toHaveBeenCalledWith(
      twEm,
      USER_ID,
      ['wms.manage_warehouses'],
      { tenantId: TENANT_A },
    )
    expect(twRbac.resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })

  it.each(['translations.translation.save', 'translations.translation.delete'])(
    '%s prepare() enforces organization scope and denies cross-org or tenant-wide writes by restricted callers',
    async (commandId) => {
      const handler = commandRegistry.get(commandId)!
      const ORG_B = '66666666-6666-4666-8666-666666666666'
      const ctx = makeCtx(['translations.manage'])

      // Authorized org A succeeds
      await expect(
        handler.prepare!(
          {
            entityType: 'catalog:catalog_product',
            entityId: ENTITY_ID,
            translations: { en: { title: 'Allowed' } },
            organizationId: ORG_A,
            tenantId: TENANT_A,
          } as never,
          ctx,
        ),
      ).resolves.toEqual({})

      // Cross-org B is rejected with 403
      await expect(
        handler.prepare!(
          {
            entityType: 'catalog:catalog_product',
            entityId: ENTITY_ID,
            translations: { en: { title: 'Blocked' } },
            organizationId: ORG_B,
            tenantId: TENANT_A,
          } as never,
          ctx,
        ),
      ).rejects.toMatchObject({ status: 403 })

      // Null organizationId (tenant-wide) is rejected for org-restricted non-superadmin
      await expect(
        handler.prepare!(
          {
            entityType: 'catalog:catalog_product',
            entityId: ENTITY_ID,
            translations: { en: { title: 'Blocked tenant-wide' } },
            organizationId: null,
            tenantId: TENANT_A,
          } as never,
          ctx,
        ),
      ).rejects.toMatchObject({ status: 403 })
    },
  )
})
