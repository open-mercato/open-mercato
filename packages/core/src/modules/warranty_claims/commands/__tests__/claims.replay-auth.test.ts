/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import '@open-mercato/core/modules/warranty_claims/commands/claims'
import '@open-mercato/core/modules/warranty_claims/commands/claim-lines'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands/replay-authorization'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const AUTHOR_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'
const CLAIM_ID = '55555555-5555-4555-8555-555555555555'

function makeContext(options: { actorId: string; features: string[]; isSuperAdmin?: boolean }) {
  const isSuperAdmin = options.isSuperAdmin === true
  const granted = new Set(options.features)
  const loadAcl = jest.fn(async () => ({
    isSuperAdmin,
    features: options.features,
    organizations: [ORG_ID],
  }))
  const userHasAllFeatures = jest.fn(async (_userId: string, required: string[]) => (
    isSuperAdmin || required.every((feature) => granted.has(feature))
  ))
  const rbacService = {
    loadAcl,
    userHasAllFeatures,
  }
  const ctx = {
    container: {
      hasRegistration: (key: string) => key === 'rbacService',
      resolve: (key: string) => {
        if (key === 'rbacService') return rbacService
        throw new Error(`Unexpected token: ${key}`)
      },
    },
    auth: {
      sub: options.actorId,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      isSuperAdmin,
    },
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  } as unknown as CommandRuntimeContext

  return { ctx, rbacService }
}

function makeLogEntry(commandId: string, actorUserId: string): CommandUndoLogEntry {
  return {
    id: `log-${commandId}`,
    commandId,
    actorUserId,
    resourceKind: 'warranty_claims.claim',
    resourceId: CLAIM_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    commandPayload: {},
  }
}

describe('warranty_claims replay authorization', () => {
  const createClaim = commandRegistry.get('warranty_claims.claim.create') as CommandHandler
  const updateClaim = commandRegistry.get('warranty_claims.claim.update') as CommandHandler
  const deleteClaim = commandRegistry.get('warranty_claims.claim.delete') as CommandHandler
  const transitionClaim = commandRegistry.get('warranty_claims.claim.transition') as CommandHandler
  const setReturnLabel = commandRegistry.get('warranty_claims.claim.set_return_label') as CommandHandler
  const createSalesReturn = commandRegistry.get('warranty_claims.claim.create_sales_return') as CommandHandler
  const createCreditMemo = commandRegistry.get('warranty_claims.claim.create_credit_memo') as CommandHandler
  const createReplacementOrder = commandRegistry.get('warranty_claims.claim.create_replacement_order') as CommandHandler
  const receiveLine = commandRegistry.get('warranty_claims.claim_line.receive') as CommandHandler
  const releaseQuarantineLine = commandRegistry.get('warranty_claims.claim_line.release_quarantine') as CommandHandler
  const setAssessmentLine = commandRegistry.get('warranty_claims.claim_line.set_assessment') as CommandHandler

  it('declares split and feature-specific replay policies on warranty claim and line commands', () => {
    expect(createClaim.replayAuthorization).toEqual({
      selfUndoFeatures: ['warranty_claims.claim.create'],
      undoFeatures: ['warranty_claims.claim.delete'],
      redoFeatures: ['warranty_claims.claim.create'],
    })
    expect(updateClaim.replayAuthorization).toEqual({ features: ['warranty_claims.claim.manage'] })
    expect(deleteClaim.replayAuthorization).toEqual({
      undoFeatures: ['warranty_claims.claim.create'],
      redoFeatures: ['warranty_claims.claim.delete'],
    })
    expect(transitionClaim.replayAuthorization).toEqual({ features: ['warranty_claims.claim.manage'] })
    expect(setReturnLabel.replayAuthorization).toEqual({ features: ['warranty_claims.claim.manage'] })
    expect(createSalesReturn.replayAuthorization).toEqual({
      selfUndoFeatures: ['warranty_claims.claim.manage', 'sales.returns.create'],
      undoFeatures: ['warranty_claims.claim.manage', 'sales.returns.manage'],
      redoFeatures: ['warranty_claims.claim.manage', 'sales.returns.create'],
    })
    expect(createCreditMemo.replayAuthorization).toEqual({
      features: ['warranty_claims.claim.manage', 'sales.credit_memos.manage'],
    })
    expect(createReplacementOrder.replayAuthorization).toEqual({
      features: ['warranty_claims.claim.manage', 'sales.orders.manage'],
    })
    expect(receiveLine.replayAuthorization).toEqual({ features: ['warranty_claims.receiving.manage'] })
    expect(releaseQuarantineLine.replayAuthorization).toEqual({ features: ['warranty_claims.receiving.manage'] })
    expect(setAssessmentLine.replayAuthorization).toEqual({ features: ['warranty_claims.claim.manage'] })
  })

  describe('warranty_claims.claim.create split create/delete replay', () => {
    it('allows own create undo with only warranty_claims.claim.create (without delete or manage)', async () => {
      const { ctx, rbacService } = makeContext({
        actorId: AUTHOR_ID,
        features: ['warranty_claims.claim.create'],
      })

      const result = await evaluateCommandReplayAuthorization({
        handler: createClaim,
        operation: 'undo',
        logEntry: makeLogEntry('warranty_claims.claim.create', AUTHOR_ID),
        ctx,
        rbacService,
      })

      expect(result.allowed).toBe(true)
    })

    it("denies another user's create undo with only warranty_claims.claim.create and allows with warranty_claims.claim.delete", async () => {
      const logEntry = makeLogEntry('warranty_claims.claim.create', AUTHOR_ID)

      const deniedCtx = makeContext({
        actorId: OTHER_USER_ID,
        features: ['warranty_claims.claim.create'],
      })
      const denied = await evaluateCommandReplayAuthorization({
        handler: createClaim,
        operation: 'undo',
        logEntry,
        ctx: deniedCtx.ctx,
        rbacService: deniedCtx.rbacService,
      })
      expect(denied.allowed).toBe(false)
      expect(denied.reason).toBe('missing_features')

      const allowedCtx = makeContext({
        actorId: OTHER_USER_ID,
        features: ['warranty_claims.claim.delete'],
      })
      const allowed = await evaluateCommandReplayAuthorization({
        handler: createClaim,
        operation: 'undo',
        logEntry,
        ctx: allowedCtx.ctx,
        rbacService: allowedCtx.rbacService,
      })
      expect(allowed.allowed).toBe(true)
    })

    it('requires warranty_claims.claim.create on redo', async () => {
      const logEntry = makeLogEntry('warranty_claims.claim.create', AUTHOR_ID)

      const deniedCtx = makeContext({
        actorId: AUTHOR_ID,
        features: ['warranty_claims.claim.delete'],
      })
      const denied = await evaluateCommandReplayAuthorization({
        handler: createClaim,
        operation: 'redo',
        logEntry,
        ctx: deniedCtx.ctx,
        rbacService: deniedCtx.rbacService,
      })
      expect(denied.allowed).toBe(false)
      expect(denied.reason).toBe('missing_features')

      const allowedCtx = makeContext({
        actorId: OTHER_USER_ID,
        features: ['warranty_claims.claim.create'],
      })
      const allowed = await evaluateCommandReplayAuthorization({
        handler: createClaim,
        operation: 'redo',
        logEntry,
        ctx: allowedCtx.ctx,
        rbacService: allowedCtx.rbacService,
      })
      expect(allowed.allowed).toBe(true)
    })

    it('enforces own-vs-other create undo through real CommandBus (own succeeds with .create, other gets 403 without .delete)', async () => {
      const logEntry = makeLogEntry('warranty_claims.claim.create', AUTHOR_ID)
      const makeBusContext = (actorId: string, features: string[]) => {
        const granted = new Set(features)
        const forkedEm = { id: 'forked-em' }
        const em = { fork: jest.fn(() => forkedEm) }
        const actionLogService = {
          findByUndoToken: jest.fn(async () => logEntry),
          claimForUndo: jest.fn(async () => true),
          releaseUndoClaim: jest.fn(async () => true),
          markUndone: jest.fn(async () => undefined),
        }
        const rbacService = {
          userHasAllFeaturesWithEntityManager: jest.fn(
            async (_em: unknown, _userId: string, required: string[]) => required.every((f) => granted.has(f)),
          ),
        }
        const dataEngine = { flushOrmEntityChanges: jest.fn(async () => undefined) }
        const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
        container.register({
          em: asValue(em),
          actionLogService: asValue(actionLogService),
          rbacService: asValue(rbacService),
          dataEngine: asValue(dataEngine),
        })
        const ctx = {
          container,
          auth: {
            sub: actorId,
            tenantId: TENANT_ID,
            orgId: ORG_ID,
            isSuperAdmin: false,
          },
          organizationScope: null,
          selectedOrganizationId: ORG_ID,
          organizationIds: [ORG_ID],
        } as unknown as CommandRuntimeContext
        return { ctx, em, actionLogService, rbacService }
      }

      const bus = new CommandBus()

      // Author undoing own create succeeds with only warranty_claims.claim.create (no .delete)
      const own = makeBusContext(AUTHOR_ID, ['warranty_claims.claim.create'])
      await expect(bus.undo('undo-own-claim', own.ctx)).resolves.toBeUndefined()
      expect(own.actionLogService.claimForUndo).toHaveBeenCalledTimes(1)
      expect(own.actionLogService.markUndone).toHaveBeenCalledTimes(1)

      // Different user undoing author's create without .delete is rejected with 403 before claiming
      const otherDenied = makeBusContext(OTHER_USER_ID, ['warranty_claims.claim.create'])
      await expect(bus.undo('undo-other-claim', otherDenied.ctx)).rejects.toMatchObject({ status: 403 })
      expect(otherDenied.actionLogService.claimForUndo).not.toHaveBeenCalled()
      expect(otherDenied.actionLogService.markUndone).not.toHaveBeenCalled()

      // Different user with warranty_claims.claim.delete succeeds
      const otherAllowed = makeBusContext(OTHER_USER_ID, ['warranty_claims.claim.delete'])
      await expect(bus.undo('undo-other-claim-allowed', otherAllowed.ctx)).resolves.toBeUndefined()
      expect(otherAllowed.actionLogService.claimForUndo).toHaveBeenCalledTimes(1)
      expect(otherAllowed.actionLogService.markUndone).toHaveBeenCalledTimes(1)
    })
  })

  describe('warranty_claims.claim.create_sales_return split create/manage replay', () => {
    it('allows own create_sales_return undo with warranty_claims.claim.manage + sales.returns.create (without sales.returns.manage)', async () => {
      const { ctx, rbacService } = makeContext({
        actorId: AUTHOR_ID,
        features: ['warranty_claims.claim.manage', 'sales.returns.create'],
      })

      const result = await evaluateCommandReplayAuthorization({
        handler: createSalesReturn,
        operation: 'undo',
        logEntry: makeLogEntry('warranty_claims.claim.create_sales_return', AUTHOR_ID),
        ctx,
        rbacService,
      })

      expect(result.allowed).toBe(true)
    })

    it("denies another user's create_sales_return undo with sales.returns.create and requires sales.returns.manage", async () => {
      const logEntry = makeLogEntry('warranty_claims.claim.create_sales_return', AUTHOR_ID)

      const deniedCtx = makeContext({
        actorId: OTHER_USER_ID,
        features: ['warranty_claims.claim.manage', 'sales.returns.create'],
      })
      const denied = await evaluateCommandReplayAuthorization({
        handler: createSalesReturn,
        operation: 'undo',
        logEntry,
        ctx: deniedCtx.ctx,
        rbacService: deniedCtx.rbacService,
      })
      expect(denied.allowed).toBe(false)
      expect(denied.reason).toBe('missing_features')

      const allowedCtx = makeContext({
        actorId: OTHER_USER_ID,
        features: ['warranty_claims.claim.manage', 'sales.returns.manage'],
      })
      const allowed = await evaluateCommandReplayAuthorization({
        handler: createSalesReturn,
        operation: 'undo',
        logEntry,
        ctx: allowedCtx.ctx,
        rbacService: allowedCtx.rbacService,
      })
      expect(allowed.allowed).toBe(true)
    })

    it('requires warranty_claims.claim.manage + sales.returns.create on redo', async () => {
      const logEntry = makeLogEntry('warranty_claims.claim.create_sales_return', AUTHOR_ID)

      const deniedCtx = makeContext({
        actorId: AUTHOR_ID,
        features: ['warranty_claims.claim.manage', 'sales.returns.manage'],
      })
      const denied = await evaluateCommandReplayAuthorization({
        handler: createSalesReturn,
        operation: 'redo',
        logEntry,
        ctx: deniedCtx.ctx,
        rbacService: deniedCtx.rbacService,
      })
      expect(denied.allowed).toBe(false)
      expect(denied.reason).toBe('missing_features')

      const allowedCtx = makeContext({
        actorId: OTHER_USER_ID,
        features: ['warranty_claims.claim.manage', 'sales.returns.create'],
      })
      const allowed = await evaluateCommandReplayAuthorization({
        handler: createSalesReturn,
        operation: 'redo',
        logEntry,
        ctx: allowedCtx.ctx,
        rbacService: allowedCtx.rbacService,
      })
      expect(allowed.allowed).toBe(true)
    })
  })

  describe('warranty_claims.claim.delete split undo/redo replay', () => {
    it('requires warranty_claims.claim.create on undo and warranty_claims.claim.delete on redo', async () => {
      const logEntry = makeLogEntry('warranty_claims.claim.delete', AUTHOR_ID)

      const undoDeniedCtx = makeContext({
        actorId: AUTHOR_ID,
        features: ['warranty_claims.claim.delete'],
      })
      const undoDenied = await evaluateCommandReplayAuthorization({
        handler: deleteClaim,
        operation: 'undo',
        logEntry,
        ctx: undoDeniedCtx.ctx,
        rbacService: undoDeniedCtx.rbacService,
      })
      expect(undoDenied.allowed).toBe(false)
      expect(undoDenied.reason).toBe('missing_features')

      const undoAllowedCtx = makeContext({
        actorId: AUTHOR_ID,
        features: ['warranty_claims.claim.create'],
      })
      const undoAllowed = await evaluateCommandReplayAuthorization({
        handler: deleteClaim,
        operation: 'undo',
        logEntry,
        ctx: undoAllowedCtx.ctx,
        rbacService: undoAllowedCtx.rbacService,
      })
      expect(undoAllowed.allowed).toBe(true)

      const redoDeniedCtx = makeContext({
        actorId: AUTHOR_ID,
        features: ['warranty_claims.claim.create'],
      })
      const redoDenied = await evaluateCommandReplayAuthorization({
        handler: deleteClaim,
        operation: 'redo',
        logEntry,
        ctx: redoDeniedCtx.ctx,
        rbacService: redoDeniedCtx.rbacService,
      })
      expect(redoDenied.allowed).toBe(false)
      expect(redoDenied.reason).toBe('missing_features')

      const redoAllowedCtx = makeContext({
        actorId: AUTHOR_ID,
        features: ['warranty_claims.claim.delete'],
      })
      const redoAllowed = await evaluateCommandReplayAuthorization({
        handler: deleteClaim,
        operation: 'redo',
        logEntry,
        ctx: redoAllowedCtx.ctx,
        rbacService: redoAllowedCtx.rbacService,
      })
      expect(redoAllowed.allowed).toBe(true)
    })
  })
})
