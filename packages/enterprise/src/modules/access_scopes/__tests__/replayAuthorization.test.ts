/** @jest-environment node */

import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization, type ReplayRbacService } from '@open-mercato/shared/lib/commands/replay-authorization'
import { createGrantCommand, deleteGrantCommand, updateGrantCommand } from '../commands/grants'
import { createRecordShareCommand, deleteRecordShareCommand, updateRecordShareCommand } from '../commands/recordShares'

const TENANT = 'tenant-1'
const HOME = 'org-home'
const ACTOR = 'delegated-admin'

function delegatedRbac(features: readonly string[]): ReplayRbacService {
  return {
    userHasAllFeatures: async (_userId, required, scope) => (
      scope.organizationId === HOME && required.every((feature) => features.includes(feature))
    ),
    resolveFeatureOrganizationAccess: async () => ({ unrestricted: false, filterOrganizationIds: () => [HOME] }),
  }
}

function evaluate(
  handler: unknown,
  operation: 'undo' | 'redo',
  features: readonly string[],
  log: { actorUserId?: string; organizationId?: string | null; tenantId?: string },
) {
  return evaluateCommandReplayAuthorization({
    handler: handler as CommandHandler<unknown, unknown>,
    operation,
    logEntry: { id: 'log-1', tenantId: TENANT, organizationId: null, actorUserId: ACTOR, ...log } as unknown as CommandUndoLogEntry,
    ctx: {
      auth: { sub: ACTOR, tenantId: TENANT, orgId: HOME },
      selectedOrganizationId: HOME,
      container: { resolve: () => null },
    } as unknown as CommandRuntimeContext,
    rbacService: delegatedRbac(features),
  })
}

describe('access scope replay authorization', () => {
  const manage = ['access_scopes.grants.manage', 'auth.users.edit']

  it.each([
    ['create', createGrantCommand],
    ['update', updateGrantCommand],
    ['delete', deleteGrantCommand],
  ])('lets a company-limited administrator replay only their own grant %s', async (_label, command) => {
    for (const operation of ['undo', 'redo'] as const) {
      await expect(evaluate(command, operation, manage, {})).resolves.toMatchObject({ allowed: true })
      await expect(evaluate(command, operation, manage, { actorUserId: 'someone-else' })).resolves.toMatchObject({ allowed: false, reason: 'missing_features' })
      await expect(evaluate(command, operation, ['access_scopes.grants.manage'], {})).resolves.toMatchObject({ allowed: false, reason: 'missing_features' })
      await expect(evaluate(command, operation, manage, { tenantId: 'tenant-2' })).resolves.toMatchObject({ allowed: false, reason: 'tenant_mismatch' })
    }
  })

  it.each([
    ['create', createRecordShareCommand, 'view', 'share'],
    ['update', updateRecordShareCommand, 'share', 'share'],
    ['delete', deleteRecordShareCommand, 'share', 'view'],
  ])('requires the feature of the resulting change for a record share %s', async (_label, command, undoFeature, redoFeature) => {
    for (const [operation, feature] of [['undo', undoFeature], ['redo', redoFeature]] as const) {
      const other = feature === 'view' ? 'share' : 'view'
      await expect(evaluate(command, operation, [`access_scopes.record_shares.${feature}`], { organizationId: HOME, actorUserId: 'someone-else' })).resolves.toMatchObject({ allowed: true })
      await expect(evaluate(command, operation, [`access_scopes.record_shares.${other}`], { organizationId: HOME, actorUserId: 'someone-else' })).resolves.toMatchObject({ allowed: false })
      await expect(evaluate(command, operation, [`access_scopes.record_shares.${feature}`], { organizationId: 'org-other' })).resolves.toMatchObject({ allowed: false })
    }
  })

  it('lets the author undo their own record share with the feature that created it', async () => {
    await expect(evaluate(createRecordShareCommand, 'undo', ['access_scopes.record_shares.share'], { organizationId: HOME })).resolves.toMatchObject({ allowed: true })
    await expect(evaluate(createRecordShareCommand, 'undo', [], { organizationId: HOME })).resolves.toMatchObject({ allowed: false })
  })
})
