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
      const previewDenied = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: translationsOnlyCtx,
        em: translationsOnlyCtx.container.resolve('em'),
        mode: 'preview',
      })
      expect(previewDenied.allowed).toBe(false)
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
      const previewAllowed = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: fullAccessCtx,
        em: fullAccessCtx.container.resolve('em'),
        mode: 'preview',
      })
      expect(previewAllowed.allowed).toBe(true)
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
})
