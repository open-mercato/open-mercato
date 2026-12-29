import { commandRegistry, evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import '@open-mercato/enterprise/modules/agent_orchestrator/commands/autoApproval'
import '@open-mercato/enterprise/modules/agent_orchestrator/commands/otelExport'
import '@open-mercato/enterprise/modules/agent_orchestrator/commands/webSearch'
import '@open-mercato/enterprise/modules/agent_orchestrator/commands/traceCapture'
import { fakeOrganizationsConnection, fakeResolveFeatureOrganizationAccess } from './support/tenantWideRbac'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '44444444-4444-4444-8444-444444444444'
const ORG_B = '55555555-5555-4555-8555-555555555555'
const USER_ID = '33333333-3333-4333-8333-333333333333'

type SettingsCommandCase = {
  commandId: string
  features: string[]
  undoPayload: Record<string, unknown>
}

const SETTINGS_CASES: SettingsCommandCase[] = [
  {
    commandId: 'agent_orchestrator.autoApprovalPolicy.update',
    features: ['agent_orchestrator.agents.manage'],
    undoPayload: {
      tenantId: TENANT_A,
      before: { enabled: false, maxAutoApproveRisk: 'low' },
      after: { enabled: true, maxAutoApproveRisk: 'medium' },
    },
  },
  {
    commandId: 'agent_orchestrator.otelExportSettings.update',
    features: ['agent_orchestrator.agents.manage'],
    undoPayload: {
      tenantId: TENANT_A,
      before: { enabled: false, destination: 'platform', content: 'metadata' },
      after: { enabled: true, destination: 'platform', content: 'metadata' },
    },
  },
  {
    commandId: 'agent_orchestrator.webSearchSettings.update',
    features: ['agent_orchestrator.agents.manage'],
    undoPayload: {
      tenantId: TENANT_A,
      before: { enabled: false },
      after: { enabled: true },
      credentialsChanged: false,
    },
  },
  {
    commandId: 'agent_orchestrator.traceCapturePolicy.update',
    features: ['agent_orchestrator.agents.manage', 'agent_orchestrator.trace.view_content'],
    undoPayload: {
      tenantId: TENANT_A,
      before: { mode: 'metadata' },
      after: { mode: 'full' },
    },
  },
]

function makeCtx(options: {
  features: string[]
  grantedOrganizationIds: string[] | null
  orgId: string | null
  liveOrganizations?: string[]
}): CommandRuntimeContext {
  const resolveFeatureOrganizationAccess = fakeResolveFeatureOrganizationAccess({
    features: options.features,
    organizationIds: options.grantedOrganizationIds,
  })
  const userHasAllFeatures = jest.fn(async (_userId: string, required: string[], scope: { organizationId: string | null }) => {
    const hasAll = required.every((feature) => options.features.includes('*') || options.features.includes(feature))
    if (!hasAll) return false
    if (options.grantedOrganizationIds === null) return true
    return scope.organizationId !== null && options.grantedOrganizationIds.includes(scope.organizationId)
  })
  const rbacService = {
    resolveFeatureOrganizationAccess,
    resolveFeatureOrganizationAccessWithEntityManager: jest.fn(
      async (_em: unknown, userId: string, required: readonly string[], input: { tenantId: string | null }) =>
        resolveFeatureOrganizationAccess(userId, required, input),
    ),
    userHasAllFeatures,
    userHasAllFeaturesWithEntityManager: jest.fn(
      async (_em: unknown, userId: string, required: string[], scope: { organizationId: string | null }) =>
        userHasAllFeatures(userId, required, scope),
    ),
  }
  const em = {
    getConnection: () => fakeOrganizationsConnection(options.liveOrganizations ?? [ORG_A, ORG_B]),
  }
  return {
    container: {
      resolve: (token: string) => {
        if (token === 'rbacService') return rbacService
        if (token === 'em') return em
        throw new Error(`Unexpected token: ${token}`)
      },
    } as never,
    auth: {
      sub: USER_ID,
      tenantId: TENANT_A,
      orgId: options.orgId,
      isSuperAdmin: false,
    } as never,
    organizationScope: {
      tenantId: TENANT_A,
      selectedId: options.orgId,
      filterIds: options.grantedOrganizationIds,
      allowedIds: options.grantedOrganizationIds,
    },
    selectedOrganizationId: options.orgId,
    organizationIds: options.grantedOrganizationIds,
  }
}

describe('agent_orchestrator tenant-wide settings replay authorization', () => {
  it.each(SETTINGS_CASES)(
    '$commandId allows all-live-organizations admin with default org on undo/redo, denies null-org log without unrestricted access, and denies partial-org admin',
    async ({ commandId, features, undoPayload }) => {
      const handler = commandRegistry.get(commandId)!
      expect(handler).toBeDefined()
      expect(
        handler.replayAuthorization && 'tenantWide' in handler.replayAuthorization
          ? handler.replayAuthorization.tenantWide
          : undefined,
      ).toBeUndefined()

      // 1. All-live-organizations admin WITH default org (logEntry.organizationId = ORG_A): allowed for undo & redo
      const defaultOrgLog: CommandUndoLogEntry = {
        resourceId: TENANT_A,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: USER_ID,
        commandPayload: { undo: undoPayload },
      }
      const allOrgsWithDefaultCtx = makeCtx({
        features,
        grantedOrganizationIds: [ORG_A, ORG_B],
        orgId: ORG_A,
      })
      for (const operation of ['undo', 'redo'] as const) {
        const evaluated = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry: defaultOrgLog,
          ctx: allOrgsWithDefaultCtx,
          em: {},
        })
        expect(evaluated.allowed).toBe(true)
        await expect(
          handler.authorizeReplay!({ operation, input: defaultOrgLog.commandPayload, ctx: allOrgsWithDefaultCtx, logEntry: defaultOrgLog }),
        ).resolves.toBeUndefined()
      }

      // 2. Same all-live-organizations admin WITHOUT default org (logEntry.organizationId = null): denied fail-closed
      const nullOrgLog: CommandUndoLogEntry = {
        resourceId: TENANT_A,
        tenantId: TENANT_A,
        organizationId: null,
        actorUserId: USER_ID,
        commandPayload: { undo: undoPayload },
      }
      const allOrgsNoDefaultCtx = makeCtx({
        features,
        grantedOrganizationIds: [ORG_A, ORG_B],
        orgId: null,
      })
      for (const operation of ['undo', 'redo'] as const) {
        const evaluated = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry: nullOrgLog,
          ctx: allOrgsNoDefaultCtx,
          em: {},
        })
        expect(evaluated.allowed).toBe(false)
        expect(evaluated.reason).toBe('missing_features')
      }

      // Unrestricted admin on null-org log still passes
      const unrestrictedCtx = makeCtx({
        features,
        grantedOrganizationIds: null,
        orgId: null,
      })
      for (const operation of ['undo', 'redo'] as const) {
        const evaluated = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry: nullOrgLog,
          ctx: unrestrictedCtx,
          em: {},
        })
        expect(evaluated.allowed).toBe(true)
        await expect(
          handler.authorizeReplay!({ operation, input: nullOrgLog.commandPayload, ctx: unrestrictedCtx, logEntry: nullOrgLog }),
        ).resolves.toBeUndefined()
      }

      // 3. Partial-organization admin ([ORG_A] only when tenant has [ORG_A, ORG_B]): denied (403)
      const partialOrgCtx = makeCtx({
        features,
        grantedOrganizationIds: [ORG_A],
        orgId: ORG_A,
      })
      for (const operation of ['undo', 'redo'] as const) {
        await expect(
          handler.authorizeReplay!({ operation, input: defaultOrgLog.commandPayload, ctx: partialOrgCtx, logEntry: defaultOrgLog }),
        ).rejects.toMatchObject({ status: 403 })
      }
    },
  )
})
