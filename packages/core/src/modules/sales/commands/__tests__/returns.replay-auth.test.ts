/** @jest-environment node */

import {
  commandRegistry,
  evaluateCommandReplayAuthorization,
  type CommandHandler,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands'

import '../returns'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CREATOR_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'
const RETURN_ID = '55555555-5555-4555-8555-555555555555'

function getHandler(id: string): CommandHandler<unknown, unknown> {
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`Expected command handler ${id}`)
  return handler
}

function makeRbac(grantedFeatures: readonly string[]): ReplayRbacService {
  const granted = new Set(grantedFeatures)
  return {
    userHasAllFeaturesWithEntityManager: jest.fn(
      async (_em: unknown, _userId: string, required: string[]) =>
        required.every((feature) => granted.has(feature) || granted.has('*')),
    ),
  }
}

function makeCtx(userId: string, features: readonly string[]): {
  ctx: CommandRuntimeContext
  rbacService: ReplayRbacService
} {
  const rbacService = makeRbac(features)
  const ctx: CommandRuntimeContext = {
    container: {
      resolve: (name: string) => {
        if (name === 'rbacService') return rbacService
        throw new Error(`Unexpected token: ${name}`)
      },
    } as unknown as CommandRuntimeContext['container'],
    auth: {
      sub: userId,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    },
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
    },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  }
  return { ctx, rbacService }
}

const fakeEm = {} as never

describe('sales.returns.* split replayAuthorization', () => {
  it('enforces selfUndoFeatures vs undoFeatures vs redoFeatures on sales.returns.create', async () => {
    const handler = getHandler('sales.returns.create')
    const logEntry: CommandUndoLogEntry = {
      id: 'log-return-create',
      commandId: 'sales.returns.create',
      resourceId: RETURN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: CREATOR_ID,
    }

    // Creator with only sales.returns.create can self-undo and redo
    const creatorCreateOnly = makeCtx(CREATOR_ID, ['sales.returns.create'])
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'undo', logEntry, ctx: creatorCreateOnly.ctx, em: fakeEm, rbacService: creatorCreateOnly.rbacService,
    })).allowed).toBe(true)
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'redo', logEntry, ctx: creatorCreateOnly.ctx, em: fakeEm, rbacService: creatorCreateOnly.rbacService,
    })).allowed).toBe(true)

    // Non-creator with only sales.returns.create is denied undo, allowed with sales.returns.manage
    const otherCreateOnly = makeCtx(OTHER_USER_ID, ['sales.returns.create'])
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'undo', logEntry, ctx: otherCreateOnly.ctx, em: fakeEm, rbacService: otherCreateOnly.rbacService,
    })).allowed).toBe(false)

    const otherManager = makeCtx(OTHER_USER_ID, ['sales.returns.manage'])
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'undo', logEntry, ctx: otherManager.ctx, em: fakeEm, rbacService: otherManager.rbacService,
    })).allowed).toBe(true)
    // Redo still requires sales.returns.create
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'redo', logEntry, ctx: otherManager.ctx, em: fakeEm, rbacService: otherManager.rbacService,
    })).allowed).toBe(false)
  })

  it('enforces sales.returns.manage on sales.returns.update for both undo and redo', async () => {
    const handler = getHandler('sales.returns.update')
    const logEntry: CommandUndoLogEntry = {
      id: 'log-return-update',
      commandId: 'sales.returns.update',
      resourceId: RETURN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: CREATOR_ID,
    }

    const createOnly = makeCtx(CREATOR_ID, ['sales.returns.create'])
    const manage = makeCtx(CREATOR_ID, ['sales.returns.manage'])

    for (const operation of ['undo', 'redo'] as const) {
      expect((await evaluateCommandReplayAuthorization({
        handler, operation, logEntry, ctx: createOnly.ctx, em: fakeEm, rbacService: createOnly.rbacService,
      })).allowed).toBe(false)
      expect((await evaluateCommandReplayAuthorization({
        handler, operation, logEntry, ctx: manage.ctx, em: fakeEm, rbacService: manage.rbacService,
      })).allowed).toBe(true)
    }
  })

  it('enforces undoFeatures (sales.returns.create) vs redoFeatures (sales.returns.manage) on sales.returns.delete', async () => {
    const handler = getHandler('sales.returns.delete')
    const logEntry: CommandUndoLogEntry = {
      id: 'log-return-delete',
      commandId: 'sales.returns.delete',
      resourceId: RETURN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: CREATOR_ID,
    }

    const createOnly = makeCtx(CREATOR_ID, ['sales.returns.create'])
    const manageOnly = makeCtx(CREATOR_ID, ['sales.returns.manage'])

    // Undo (re-creates deleted return) requires sales.returns.create
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'undo', logEntry, ctx: createOnly.ctx, em: fakeEm, rbacService: createOnly.rbacService,
    })).allowed).toBe(true)
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'undo', logEntry, ctx: manageOnly.ctx, em: fakeEm, rbacService: manageOnly.rbacService,
    })).allowed).toBe(false)

    // Redo (deletes return again) requires sales.returns.manage
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'redo', logEntry, ctx: createOnly.ctx, em: fakeEm, rbacService: createOnly.rbacService,
    })).allowed).toBe(false)
    expect((await evaluateCommandReplayAuthorization({
      handler, operation: 'redo', logEntry, ctx: manageOnly.ctx, em: fakeEm, rbacService: manageOnly.rbacService,
    })).allowed).toBe(true)
  })
})
