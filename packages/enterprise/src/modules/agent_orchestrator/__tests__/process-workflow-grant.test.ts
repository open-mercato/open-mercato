/** @jest-environment node */
import {
  GENERATED_WORKFLOW_METADATA,
  buildSingleAgentWorkflow,
} from '../lib/processes/materializeAgentWorkflow'
import {
  authorizeProcessWorkflowEdit,
  authorizeProcessWorkflowGrant,
} from '../lib/processes/workflowGrant'

/**
 * A process's execution grant is a PRIVILEGE decision
 * (`.ai/specs/enterprise/agent-orchestrator/2026-09-06-business-process-workflow-unification.md` §2).
 *
 * `grantedFeatures` on a process definition becomes the bound workflow's, and
 * core mints a least-privilege principal from it. Core gates its own definitions
 * API on `workflows.definitions.grant_features` PLUS a subset check against the
 * saving user's own features, and re-authorises any retained grant whenever
 * workflow execution changes (`authorizeWorkflowDefinitionEdit`).
 */

function makeCtx(input: {
  userId?: string | null
  tenantId?: string | null
  orgId?: string | null
  /** Features the saving user actually holds; every `userHasAllFeatures` ask is checked against it. */
  held?: string[]
  rbacAvailable?: boolean
}) {
  const held = input.held ?? []
  const matches = (feature: string) =>
    held.some(
      (grant) =>
        grant === '*'
        || (grant.endsWith('.*')
          && (feature === grant.slice(0, -2) || feature.startsWith(`${grant.slice(0, -2)}.`)))
        || grant === feature,
    )
  const rbacService = {
    userHasAllFeatures: jest.fn(async (_userId: string, features: string[]) =>
      features.every((feature) => matches(feature)),
    ),
    getGrantedFeatures: jest.fn(async () => [...held]),
  }
  const tenantId = input.tenantId === undefined ? 'tenant-1' : input.tenantId
  const orgId = input.orgId === undefined ? 'org-1' : input.orgId
  return {
    ctx: {
      auth:
        input.userId === null
          ? null
          : { sub: input.userId ?? 'user-1', tenantId, orgId },
      selectedOrganizationId: orgId,
      container: {
        resolve: (token: string) => {
          if (token !== 'rbacService') throw new Error(`unexpected resolve(${token})`)
          if (input.rbacAvailable === false) throw new Error('[internal] rbacService not registered')
          return rbacService
        },
      },
    } as never,
    rbacService,
  }
}

const GRANT_FEATURE = 'workflows.definitions.grant_features'
const ORIGINAL_AGENT = {
  agentId: 'deals.health_check',
  onResult: { alwaysAsk: true as const },
}
const SWAPPED_AGENT = {
  agentId: 'support.ticket_triage',
  onResult: { alwaysAsk: true as const },
}

describe('authorizeProcessWorkflowGrant', () => {
  it('refuses a grant from an author who lacks the grant feature itself', async () => {
    const failure = await authorizeProcessWorkflowGrant(
      makeCtx({ held: ['workflows.instances.view'] }).ctx,
      { requested: ['workflows.instances.view'], current: [] },
    )
    expect(failure).not.toBeNull()
    expect(failure?.status).toBe(403)
    expect(failure?.body.code).toBe('WORKFLOW_GRANT_FEATURE_REQUIRED')
  })

  it('refuses a grant wider than what the author holds — no privilege escalation', async () => {
    const failure = await authorizeProcessWorkflowGrant(
      makeCtx({ held: [GRANT_FEATURE, 'workflows.instances.view'] }).ctx,
      { requested: ['workflows.instances.view', 'auth.users.manage'], current: [] },
    )
    expect(failure).not.toBeNull()
    expect(failure?.status).toBe(403)
    expect(failure?.body.code).toBe('WORKFLOW_GRANT_EXCEEDS_GRANTOR_FEATURES')
    expect(failure?.body.details?.missingFeatures).toEqual(['auth.users.manage'])
  })

  it('allows a grant the author both may make and already holds', async () => {
    const failure = await authorizeProcessWorkflowGrant(
      makeCtx({ held: [GRANT_FEATURE, 'workflows.instances.view', 'workflows.instances.create'] }).ctx,
      { requested: ['workflows.instances.view', 'workflows.instances.create'], current: [] },
    )
    expect(failure).toBeNull()
  })

  it('treats a NO-OP change as no privilege change, so an ordinary save is never gated', async () => {
    // Otherwise every metadata edit of a granted definition would demand the
    // grant feature — including edits by someone who may not make grants.
    const failure = await authorizeProcessWorkflowGrant(
      makeCtx({ held: [] }).ctx,
      { requested: ['workflows.instances.view'], current: ['workflows.instances.view'] },
    )
    expect(failure).toBeNull()
  })

  it('ignores ordering and duplicates when deciding whether the grant changed', async () => {
    const failure = await authorizeProcessWorkflowGrant(
      makeCtx({ held: [] }).ctx,
      { requested: ['b', 'a', 'a'], current: ['a', 'b'] },
    )
    expect(failure).toBeNull()
  })

  it('refuses when there is no authenticated author to check', async () => {
    const failure = await authorizeProcessWorkflowGrant(
      makeCtx({ userId: null }).ctx,
      { requested: ['workflows.instances.view'], current: [] },
    )
    expect(failure?.status).toBe(403)
  })

  it('FAILS CLOSED when the check cannot run — an unrunnable check is not a passed one', async () => {
    const failure = await authorizeProcessWorkflowGrant(
      makeCtx({ rbacAvailable: false }).ctx,
      { requested: ['workflows.instances.view'], current: [] },
    )
    expect(failure?.status).toBe(503)
  })

  it('still lets a no-op through when the peer is unavailable — nothing new was asked for', async () => {
    const failure = await authorizeProcessWorkflowGrant(
      makeCtx({ rbacAvailable: false }).ctx,
      { requested: ['workflows.instances.view'], current: ['workflows.instances.view'] },
    )
    expect(failure).toBeNull()
  })
})

describe('authorizeProcessWorkflowEdit', () => {
  const existingDefinition = buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT })
  const existingWorkflow = {
    workflowId: 'process_44444444444444448444444444444444',
    definition: existingDefinition,
    metadata: { ...GENERATED_WORKFLOW_METADATA, generatedBy: { module: 'agent_orchestrator', ownerId: 'proc-1' } },
    grantedFeatures: ['customers.people.view', 'sales.orders.view'],
    enabled: true,
    createdBy: 'admin-1',
    deletedAt: null,
  }

  it('rejects swapping the agent while retaining an existing grant when the editor lacks grant_features (issue #13892)', async () => {
    const { ctx } = makeCtx({ userId: 'manager-1', held: ['agent_orchestrator.processes.manage'] })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: SWAPPED_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure).toEqual({
      status: 403,
      body: { error: 'Insufficient permissions', code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' },
    })
  })

  it('rejects swapping the agent when the editor has grant_features but lacks one of the retained granted features', async () => {
    const { ctx } = makeCtx({
      userId: 'manager-1',
      held: [GRANT_FEATURE, 'customers.people.view'],
    })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: SWAPPED_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure).toEqual({
      status: 403,
      body: {
        error: 'Insufficient permissions',
        code: 'WORKFLOW_GRANT_EXCEEDS_GRANTOR_FEATURES',
        details: { missingFeatures: ['sales.orders.view'] },
      },
    })
  })

  it('rejects changing onResult or outputMapping while retaining an existing grant without authority', async () => {
    const { ctx } = makeCtx({ userId: 'manager-1', held: ['agent_orchestrator.processes.manage'] })

    const onResultFailure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({
          singleAgent: {
            agentId: ORIGINAL_AGENT.agentId,
            onResult: { autoApproveThreshold: 0.5, autoApproveMargin: 0 },
          },
        }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(onResultFailure?.status).toBe(403)
    expect(onResultFailure?.body.code).toBe('WORKFLOW_GRANT_FEATURE_REQUIRED')

    const outputMappingFailure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({
          singleAgent: {
            ...ORIGINAL_AGENT,
            outputMapping: { stage: 'dealStage' },
          },
        }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(outputMappingFailure?.status).toBe(403)
    expect(outputMappingFailure?.body.code).toBe('WORKFLOW_GRANT_FEATURE_REQUIRED')
  })

  it('rejects re-enabling a disabled granted process without grant authority, but allows disabling it', async () => {
    const { ctx } = makeCtx({ userId: 'manager-1', held: ['agent_orchestrator.processes.manage'] })

    const reEnableFailure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow: { ...existingWorkflow, enabled: false },
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(reEnableFailure?.status).toBe(403)
    expect(reEnableFailure?.body.code).toBe('WORKFLOW_GRANT_FEATURE_REQUIRED')

    const disableResult = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow: { ...existingWorkflow, enabled: true },
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: false,
      },
    })
    expect(disableResult).toBeNull()
  })

  it('allows non-execution metadata edits (e.g. renaming the process) without holding the granted features', async () => {
    const { ctx, rbacService } = makeCtx({ userId: 'manager-1', held: ['agent_orchestrator.processes.manage'] })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['sales.orders.view', 'customers.people.view'],
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure).toBeNull()
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('ignores cosmetic Studio editor positions when deciding whether execution changed', async () => {
    const withEditorPositions = {
      ...existingDefinition,
      steps: (existingDefinition.steps as Array<Record<string, unknown>>).map((step) => ({
        ...step,
        _editorPosition: { x: 100, y: 200 },
        metadata: { note: 'cosmetic' },
      })),
    }
    const { ctx } = makeCtx({ userId: 'manager-1', held: [] })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow: { ...existingWorkflow, definition: withEditorPositions },
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure).toBeNull()
  })

  it('allows swapping the agent when the editor holds grant_features and all retained features (including wildcards)', async () => {
    const { ctx } = makeCtx({
      userId: 'grant-editor',
      held: [GRANT_FEATURE, 'customers.*', 'sales.orders.view'],
    })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: SWAPPED_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure).toBeNull()
  })

  it('rejects a non-author clearing the grant or swapping the agent on an ungranted workflow', async () => {
    const { ctx } = makeCtx({ userId: 'manager-1', held: [GRANT_FEATURE, 'customers.*', 'sales.*'] })

    const clearGrantFailure = await authorizeProcessWorkflowEdit(ctx, {
      requested: [],
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(clearGrantFailure?.status).toBe(403)
    expect(clearGrantFailure?.body.code).toBe('WORKFLOW_EXECUTION_AUTHOR_REQUIRED')

    const ungrantedSwapFailure = await authorizeProcessWorkflowEdit(ctx, {
      requested: [],
      existingWorkflow: { ...existingWorkflow, grantedFeatures: null },
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: SWAPPED_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(ungrantedSwapFailure?.status).toBe(403)
    expect(ungrantedSwapFailure?.body.code).toBe('WORKFLOW_EXECUTION_AUTHOR_REQUIRED')

    const ungrantedRename = await authorizeProcessWorkflowEdit(ctx, {
      requested: [],
      existingWorkflow: { ...existingWorkflow, grantedFeatures: null },
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(ungrantedRename).toBeNull()
  })

  it('allows the original author to swap the agent on their own ungranted workflow', async () => {
    const { ctx } = makeCtx({ userId: 'admin-1', held: [] })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: [],
      existingWorkflow: { ...existingWorkflow, grantedFeatures: null },
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: SWAPPED_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure).toBeNull()
  })

  it('fails closed with 503 when rbacService is unavailable on an execution change', async () => {
    const { ctx } = makeCtx({ userId: 'manager-1', rbacAvailable: false })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: SWAPPED_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure?.status).toBe(503)
  })

  it('evaluates RBAC in the explicit target scope rather than the caller home or selected org', async () => {
    const { ctx, rbacService } = makeCtx({
      userId: 'manager-1',
      tenantId: 'tenant-1',
      orgId: 'home-org',
      held: [GRANT_FEATURE, 'customers.people.view', 'sales.orders.view'],
    })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view', 'sales.orders.view'],
      scope: { tenantId: 'tenant-1', organizationId: 'child-org' },
      existingWorkflow,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: SWAPPED_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure).toBeNull()
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'manager-1',
      [GRANT_FEATURE],
      { tenantId: 'tenant-1', organizationId: 'child-org' },
    )
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'manager-1',
      ['customers.people.view', 'sales.orders.view'],
      { tenantId: 'tenant-1', organizationId: 'child-org' },
    )
  })

  it('delegates to grant-change checks when there is no existing workflow yet', async () => {
    const { ctx } = makeCtx({ userId: 'manager-1', held: [] })
    const failure = await authorizeProcessWorkflowEdit(ctx, {
      requested: ['customers.people.view'],
      existingWorkflow: null,
      nextWorkflow: {
        definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
        metadata: GENERATED_WORKFLOW_METADATA,
        enabled: true,
      },
    })
    expect(failure?.status).toBe(403)
    expect(failure?.body.code).toBe('WORKFLOW_GRANT_FEATURE_REQUIRED')
  })
})
