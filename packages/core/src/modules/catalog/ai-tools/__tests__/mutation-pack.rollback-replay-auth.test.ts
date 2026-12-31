/** @jest-environment node */

const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const runMock = jest.fn()
const createRunnerMock = jest.fn(() => ({ run: runMock }))
const runRouteMutationGuardsMock = jest.fn()
const reportTelemetryErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/aiToolScope'),
  resolveAiToolScope: async (ctx: { tenantId: string | null; organizationId: string | null }) => ({
    tenantId: ctx.tenantId!,
    organizationId: ctx.organizationId,
    organizationIds: ctx.organizationId ? [ctx.organizationId] : undefined,
    denyAll: false,
    where: {
      tenantId: ctx.tenantId!,
      ...(ctx.organizationId ? { organizationId: { $in: [ctx.organizationId] } } : {}),
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(),
  loadCustomFieldDefinitionIndex: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/ai/api-operation-runner', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/ai/api-operation-runner')
  return {
    ...actual,
    createAiApiOperationRunner: (...args: unknown[]) => createRunnerMock(...args),
  }
})

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/route-mutation-guard'),
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import '../../commands/prices'
import { asValue, createContainer, InjectionMode } from 'awilix'
import mutationAiTools from '../mutation-pack'
import { CatalogProduct, CatalogProductPrice } from '../../data/entities'
import { CommandBus, commandRegistry, registerCommand, unregisterCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands/types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const PRODUCT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PRICE_A = '44444444-4444-4444-8444-444444444444'
const PRICE_KIND_REGULAR = '55555555-5555-4555-8555-555555555555'
const PRODUCT_UPDATED_AT = new Date('2026-10-15T10:00:00.000Z')
const PRICE_UPDATED_AT = new Date('2026-10-15T10:05:00.000Z')

describe('catalog AI mutation-pack compensating price rollback replay authorization', () => {
  const realUpdatePriceHandler = commandRegistry.get('catalog.prices.update') as CommandHandler

  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
    runMock.mockReset()
    createRunnerMock.mockClear()
    runRouteMutationGuardsMock.mockReset()
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      runAfterSuccess: jest.fn().mockResolvedValue(undefined),
    })
    reportTelemetryErrorMock.mockReset()
  })

  afterEach(() => {
    unregisterCommand('catalog.prices.update')
    registerCommand(realUpdatePriceHandler)
  })

  function setupScenario(options: { revokePricingOnRollback: boolean }) {
    const product = {
      id: PRODUCT_A,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      title: 'Widget',
      subtitle: 'shiny',
      description: 'A widget.',
      sku: 'SKU-A',
      handle: 'widget',
      isActive: true,
      primaryCurrencyCode: 'USD',
      updatedAt: PRODUCT_UPDATED_AT,
    }
    const price = {
      id: PRICE_A,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      product: PRODUCT_A,
      variant: null,
      offer: null,
      priceKind: {
        id: PRICE_KIND_REGULAR,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        code: 'regular',
        title: 'Regular',
        displayMode: 'including-tax',
        isPromotion: false,
        isActive: true,
        deletedAt: null,
      },
      currencyCode: 'USD',
      kind: 'regular',
      minQuantity: 1,
      maxQuantity: null,
      unitPriceGross: '10.00',
      unitPriceNet: '8.13',
      taxRate: '23',
      taxAmount: '1.87',
      channelId: null,
      userId: null,
      userGroupId: null,
      customerId: null,
      customerGroupId: null,
      startsAt: null,
      endsAt: null,
      updatedAt: PRICE_UPDATED_AT,
    }

    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      if (entity === CatalogProductPrice) return price
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])

    // Product PUT fails after price update committed, triggering compensating commandBus.undo()
    runMock.mockResolvedValue({
      success: false,
      error: 'Product update conflict',
      details: { code: 'conflict' },
    })

    const undoSpy = jest.fn(async () => undefined)
    expect(realUpdatePriceHandler.replayAuthorization).toEqual({
      features: ['catalog.pricing.manage'],
    })
    unregisterCommand('catalog.prices.update')
    registerCommand({
      id: 'catalog.prices.update',
      replayAuthorization: realUpdatePriceHandler.replayAuthorization,
      execute: jest.fn(async () => ({ priceId: PRICE_A })),
      buildLog: () => ({
        actionLabel: 'Update price',
        resourceKind: 'catalog.price',
        resourceId: PRICE_A,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }),
      undo: undoSpy,
    })

    let storedLog: Record<string, unknown> | null = null
    const actionLogService = {
      log: jest.fn(async (input: Record<string, unknown>) => {
        storedLog = {
          id: 'log-price-update-1',
          commandId: 'catalog.prices.update',
          actorUserId: USER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          resourceKind: 'catalog.price',
          resourceId: PRICE_A,
          undoToken: input.undoToken ?? 'undo-price-token-1',
          commandPayload: input.commandPayload ?? {},
        }
        return storedLog
      }),
      findByUndoToken: jest.fn(async (token: string) => (
        storedLog && storedLog.undoToken === token ? storedLog : null
      )),
      claimForUndo: jest.fn(async () => true),
      releaseUndoClaim: jest.fn(async () => true),
      markUndone: jest.fn(async () => undefined),
    }

    const grantedFeatures = new Set(['catalog.products.manage', 'catalog.pricing.manage'])
    // Deliberately does NOT include audit_logs.undo_self!
    const userHasAllFeaturesWithEntityManager = jest.fn(
      async (_em: unknown, _userId: string, required: string[]) => {
        if (options.revokePricingOnRollback) {
          return false
        }
        return required.every((f) => grantedFeatures.has(f))
      },
    )
    const rbacService = {
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: false,
        organizations: [ORG_ID],
        features: Array.from(grantedFeatures),
      })),
      userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) => (
        required.every((f) => grantedFeatures.has(f))
      )),
      userHasAllFeaturesWithEntityManager,
    }

    const forkedEm = { id: 'forked-em', flush: jest.fn(async () => undefined) }
    const em = {
      flush: jest.fn(async () => undefined),
      fork: jest.fn(() => forkedEm),
    }
    const dataEngine = {
      flushOrmEntityChanges: jest.fn(async () => undefined),
    }
    const commandBus = new CommandBus()
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue(em),
      commandBus: asValue(commandBus),
      rbacService: asValue(rbacService),
      actionLogService: asValue(actionLogService),
      dataEngine: asValue(dataEngine),
      currencyPrecisionService: asValue(undefined),
    })

    const tool = mutationAiTools.find((entry) => entry.name === 'catalog.update_product')!
    const ctx = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      container: container as never,
      userFeatures: Array.from(grantedFeatures),
      isSuperAdmin: false,
      expectedRecordVersions: { [PRODUCT_A]: PRODUCT_UPDATED_AT.toISOString() },
    }

    return {
      tool,
      ctx,
      undoSpy,
      actionLogService,
      userHasAllFeaturesWithEntityManager,
      forkedEm,
    }
  }

  it('succeeds on compensating price rollback with catalog.pricing.manage without audit_logs.undo_self', async () => {
    const { tool, ctx, undoSpy, actionLogService, userHasAllFeaturesWithEntityManager, forkedEm } = setupScenario({
      revokePricingOnRollback: false,
    })

    await expect(
      tool.handler(
        {
          productId: PRODUCT_A,
          title: 'Updated Widget',
          price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toThrow('Product update conflict')

    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      forkedEm,
      USER_ID,
      ['catalog.pricing.manage'],
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(actionLogService.claimForUndo).toHaveBeenCalledTimes(1)
    expect(undoSpy).toHaveBeenCalledTimes(1)
    expect(reportTelemetryErrorMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on compensating price rollback when catalog.pricing.manage is revoked', async () => {
    const { tool, ctx, undoSpy, actionLogService, userHasAllFeaturesWithEntityManager, forkedEm } = setupScenario({
      revokePricingOnRollback: true,
    })

    await expect(
      tool.handler(
        {
          productId: PRODUCT_A,
          title: 'Updated Widget',
          price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toThrow('Product update conflict (price rollback failed — manual verification required)')

    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      forkedEm,
      USER_ID,
      ['catalog.pricing.manage'],
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(actionLogService.claimForUndo).not.toHaveBeenCalled()
    expect(undoSpy).not.toHaveBeenCalled()
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: 403 }),
      expect.objectContaining({
        module: 'catalog',
        code: 'catalog.ai_price_rollback_failed',
      }),
    )
  })
})
