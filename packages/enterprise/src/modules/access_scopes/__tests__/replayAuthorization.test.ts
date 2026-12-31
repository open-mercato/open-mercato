/** @jest-environment node */

import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization, type ReplayRbacService } from '@open-mercato/shared/lib/commands/replay-authorization'
import { createDimensionCommand, deleteDimensionCommand, updateDimensionCommand } from '../commands/dimensions'
import { deleteFieldPolicyCommand, updateFieldPolicyCommand } from '../commands/fieldPolicies'
import { createGrantCommand, deleteGrantCommand, updateGrantCommand } from '../commands/grants'
import { createRecordShareCommand, deleteRecordShareCommand, updateRecordShareCommand } from '../commands/recordShares'
import { updateReportingCapsCommand } from '../commands/reportingCaps'
import { clearReportingLineCommand, setReportingLineCommand } from '../commands/reportingLines'
import { updateVisibilityPolicyCommand } from '../commands/visibilityPolicies'

const TENANT = 'tenant-1'
const HOME = 'org-home'
const SECOND = 'org-second'
const ACTOR = 'delegated-admin'

type Reach = { organizationIds: readonly string[] | null; selectedOrganizationId?: string }

function rbacWithReach(features: readonly string[], organizationIds: readonly string[] | null): ReplayRbacService {
  const holds = (required: readonly string[]) => required.every((feature) => features.includes(feature))
  return {
    userHasAllFeatures: async (_userId, required, scope) => (
      holds(required)
      && (organizationIds === null || (scope.organizationId !== null && organizationIds.includes(scope.organizationId)))
    ),
    resolveFeatureOrganizationAccess: async (_userId, required) => ({
      unrestricted: organizationIds === null && holds(required),
      filterOrganizationIds: () => [...(organizationIds ?? [])],
    }),
  }
}

function evaluate(
  handler: unknown,
  operation: 'undo' | 'redo',
  features: readonly string[],
  log: { actorUserId?: string; organizationId?: string | null; tenantId?: string },
  reach: Reach = { organizationIds: [HOME] },
) {
  return evaluateCommandReplayAuthorization({
    handler: handler as CommandHandler<unknown, unknown>,
    operation,
    logEntry: { id: 'log-1', tenantId: TENANT, organizationId: null, actorUserId: ACTOR, ...log } as unknown as CommandUndoLogEntry,
    ctx: {
      auth: { sub: ACTOR, tenantId: TENANT, orgId: HOME },
      selectedOrganizationId: reach.selectedOrganizationId ?? HOME,
      container: { resolve: () => null },
    } as unknown as CommandRuntimeContext,
    rbacService: rbacWithReach(features, reach.organizationIds),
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

  it.each([
    ['create', createGrantCommand],
    ['update', updateGrantCommand],
    ['delete', deleteGrantCommand],
  ])('checks a grant %s against the selected company, not the home company', async (_label, command) => {
    for (const operation of ['undo', 'redo'] as const) {
      await expect(evaluate(command, operation, manage, {}, { organizationIds: [SECOND], selectedOrganizationId: SECOND })).resolves.toMatchObject({ allowed: true })
      await expect(evaluate(command, operation, manage, {}, { organizationIds: [HOME], selectedOrganizationId: SECOND })).resolves.toMatchObject({ allowed: false, reason: 'missing_features' })
    }
  })

  it.each([
    ['create', createGrantCommand],
    ['update', updateGrantCommand],
    ['delete', deleteGrantCommand],
  ])('lets a tenant-wide administrator replay a grant %s of another actor', async (_label, command) => {
    for (const operation of ['undo', 'redo'] as const) {
      await expect(evaluate(command, operation, manage, { actorUserId: 'someone-else' }, { organizationIds: null })).resolves.toMatchObject({ allowed: true })
      await expect(evaluate(command, operation, ['access_scopes.grants.manage'], { actorUserId: 'someone-else' }, { organizationIds: null })).resolves.toMatchObject({ allowed: false, reason: 'missing_features' })
    }
  })

  it.each([
    ['dimensions.create', createDimensionCommand, 'dimensions'],
    ['dimensions.update', updateDimensionCommand, 'dimensions'],
    ['dimensions.delete', deleteDimensionCommand, 'dimensions'],
    ['field_policies.update', updateFieldPolicyCommand, 'fields'],
    ['field_policies.delete', deleteFieldPolicyCommand, 'fields'],
    ['reporting_caps.update', updateReportingCapsCommand, 'hierarchy'],
    ['reporting_lines.set', setReportingLineCommand, 'hierarchy'],
    ['reporting_lines.clear', clearReportingLineCommand, 'hierarchy'],
    ['visibility_policies.update', updateVisibilityPolicyCommand, 'visibility'],
  ])('requires tenant-wide access to replay %s, whatever company the log carries', async (_label, command, area) => {
    for (const operation of ['undo', 'redo'] as const) {
      for (const organizationId of [null, HOME]) {
        await expect(evaluate(command, operation, [`access_scopes.${area}.manage`], { organizationId }, { organizationIds: null })).resolves.toMatchObject({ allowed: true })
        await expect(evaluate(command, operation, [`access_scopes.${area}.manage`], { organizationId })).resolves.toMatchObject({ allowed: false, reason: 'missing_features' })
        await expect(evaluate(command, operation, [`access_scopes.${area}.view`], { organizationId }, { organizationIds: null })).resolves.toMatchObject({ allowed: false, reason: 'missing_features' })
      }
    }
  })
})
