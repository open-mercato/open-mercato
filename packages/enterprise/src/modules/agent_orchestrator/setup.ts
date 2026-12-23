import type { InitSetupContext, ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { seedAgentOrchestratorExamples } from './lib/seeds'
import { seedDefaultEvalAssertions } from './lib/eval/defaultAssertions'
import { seedDefaultAgentIcons } from './lib/settings/agentSettings'
import { syncGroundingSets } from './lib/guardrails/syncGroundingSets'
import { syncIntegritySets } from './lib/guardrails/integrity/integritySets'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AGENT_ORCHESTRATOR_EXTERNAL_RUN_EXPIRY_QUEUE,
  AGENT_ORCHESTRATOR_METRIC_ROLLUP_QUEUE,
  AGENT_ORCHESTRATOR_PRICING_SYNC_QUEUE,
} from './lib/queue'
import {
  registerTraceContentRetentionSchedule,
  stableScheduleUuid,
  type SchedulerServiceLike,
} from './lib/trace/contentRetentionSchedule'

const logger = createLogger('agent_orchestrator').child({ component: 'setup' })

async function ensureMetricRollupSchedule(ctx: {
  container: import('awilix').AwilixContainer
  tenantId: string
  organizationId: string
}): Promise<void> {
  const cradle = ctx.container as { hasRegistration?: (name: string) => boolean }
  if (typeof cradle.hasRegistration !== 'function' || !cradle.hasRegistration('schedulerService')) return

  try {
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    const schedulerService = ctx.container.resolve('schedulerService') as SchedulerServiceLike
    await schedulerService.register({
      id: stableScheduleUuid(`agent_orchestrator:metric-rollup:${ctx.organizationId}`),
      name: 'Agent metric rollup',
      description: 'Precomputes per-agent KPI windows into append-only rollup rows every 300s.',
      scopeType: 'organization',
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      scheduleType: 'interval',
      scheduleValue: '300s',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: AGENT_ORCHESTRATOR_METRIC_ROLLUP_QUEUE,
      targetPayload: { scope },
      sourceType: 'module',
      sourceModule: 'agent_orchestrator',
      isEnabled: true,
    })
  } catch (error) {
    logger.warn('failed to register metric-rollup schedule', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function ensureTraceContentRetentionSchedule(ctx: {
  container: import('awilix').AwilixContainer
  tenantId: string
  organizationId: string
}): Promise<void> {
  try {
    await registerTraceContentRetentionSchedule(ctx.container, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })
  } catch (error) {
    logger.warn('failed to register trace-content-retention schedule', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function ensurePricingSyncSchedule(container: import('awilix').AwilixContainer): Promise<void> {
  const cradle = container as { hasRegistration?: (name: string) => boolean }
  if (typeof cradle.hasRegistration !== 'function' || !cradle.hasRegistration('schedulerService')) return
  try {
    const schedulerService = container.resolve('schedulerService') as SchedulerServiceLike
    await schedulerService.register({
      id: stableScheduleUuid('agent_orchestrator:pricing-sync'),
      name: 'Agent model price sync',
      description: 'Daily sync of the model price catalog from LiteLLM, cross-checked against models.dev. Off with OM_AGENT_PRICING_SYNC=off.',
      scopeType: 'system',
      scheduleType: 'interval',
      scheduleValue: '24h',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: AGENT_ORCHESTRATOR_PRICING_SYNC_QUEUE,
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'agent_orchestrator',
      isEnabled: true,
    })
  } catch (error) {
    logger.warn('failed to register pricing-sync schedule', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function ensureExternalRunExpirySchedule(container: import('awilix').AwilixContainer): Promise<void> {
  const cradle = container as { hasRegistration?: (name: string) => boolean }
  if (typeof cradle.hasRegistration !== 'function' || !cradle.hasRegistration('schedulerService')) return
  try {
    const schedulerService = container.resolve('schedulerService') as SchedulerServiceLike
    await schedulerService.register({
      id: stableScheduleUuid('agent_orchestrator:agent-external-run-expiry'),
      name: 'Agent external run expiry',
      description: 'Every minute, fails agent runs waiting on an external runtime past their deadline (external_timeout).',
      scopeType: 'system',
      scheduleType: 'interval',
      scheduleValue: '60s',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: AGENT_ORCHESTRATOR_EXTERNAL_RUN_EXPIRY_QUEUE,
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'agent_orchestrator',
      isEnabled: true,
    })
  } catch (error) {
    logger.warn('failed to register external-run-expiry schedule', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function ensureAgentSchedules(ctx: {
  container: import('awilix').AwilixContainer
  tenantId: string
  organizationId: string
}): Promise<void> {
  await ensureMetricRollupSchedule(ctx)
  await ensureTraceContentRetentionSchedule(ctx)
  await ensurePricingSyncSchedule(ctx.container)
  await ensureExternalRunExpirySchedule(ctx.container)
}

export async function syncDeclaredAgentPrincipals(ctx: InitSetupContext): Promise<void> {
  try {
    const { ensureAgentsLoaded, listAgentEntries } = await import('./lib/sdk/defineAgent')
    const { syncAgentPrincipals } = await import('./lib/identity/syncAgentPrincipals')
    await ensureAgentsLoaded()
    await syncAgentPrincipals(
      ctx.container,
      { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
      { agents: listAgentEntries() },
    )
  } catch (error) {
    logger.warn('failed to sync declared agent principals', {
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.principal_sync_failed',
    })
  }
}

export const setup: ModuleSetupConfig = {
  // Mirrors the frozen ACL feature set (mvp/00-overview.md §ACL features):
  //   agents.view · agents.run · proposals.view · proposals.dispose · workflows.author
  // Every concrete feature appears under at least one role (the wildcard
  // `agent_orchestrator.*` is the contract per packages/core/AGENTS.md § ACL).
  //
  // Persona mapping:
  //   superadmin / admin — full wildcard.
  //   operator — works the My caseload queue and disposes proposals; cannot run
  //              the playground or author workflows.
  //   engineer — runs the Playground, authors the INVOKE_AGENT builder node, and
  //              reads proposals; does NOT dispose (HITL stays with the operator).
  //
  // NOTE: the standard default roles created by auth setup are superadmin/admin/
  // employee (see auth/lib/setup-app.ts DEFAULT_ROLE_NAMES). `operator` and
  // `engineer` are NOT default roles, so those grants are picked up by
  // ensureDefaultRoleAcls' custom-role branch only when a deployment actually
  // creates those roles (the demo runbook step 0 creates them); listing them is
  // a safe no-op otherwise. `employee` mirrors the operator caseload grants so a
  // stock tenant still gets a usable disposition persona out of the box.
  defaultRoleFeatures: {
    superadmin: ['agent_orchestrator.*'],
    admin: ['agent_orchestrator.*'],
    employee: [
      'agent_orchestrator.agents.view',
      'agent_orchestrator.proposals.view',
      'agent_orchestrator.proposals.dispose',
      'agent_orchestrator.trace.view',
      'agent_orchestrator.trace.correct',
      'agent_orchestrator.guardrail.read',
      'agent_orchestrator.context.read',
      'agent_orchestrator.identity.read',
      'agent_orchestrator.processes.view',
      'agent_orchestrator.processes.run',
    ],
    operator: [
      'agent_orchestrator.agents.view',
      'agent_orchestrator.proposals.view',
      'agent_orchestrator.proposals.dispose',
      'agent_orchestrator.trace.view',
      'agent_orchestrator.trace.correct',
      'agent_orchestrator.guardrail.read',
      'agent_orchestrator.context.read',
      'agent_orchestrator.identity.read',
      'agent_orchestrator.processes.view',
      'agent_orchestrator.processes.run',
    ],
    engineer: [
      'agent_orchestrator.agents.view',
      'agent_orchestrator.agents.run',
      'agent_orchestrator.agents.manage',
      'agent_orchestrator.proposals.view',
      'agent_orchestrator.workflows.author',
      'agent_orchestrator.trace.view',
      'agent_orchestrator.eval.manage',
      'agent_orchestrator.eval.run',
      'agent_orchestrator.eval.export',
      'agent_orchestrator.guardrail.read',
      'agent_orchestrator.guardrail.manage',
      'agent_orchestrator.context.read',
      'agent_orchestrator.identity.read',
      'agent_orchestrator.identity.manage',
      'agent_orchestrator.processes.view',
      'agent_orchestrator.processes.manage',
      'agent_orchestrator.processes.run',
    ],
  },

  // The auto-approve threshold is NOT seeded here (it lives in the INVOKE_AGENT
  // node config; the shared `module_configs` store is global, not tenant-scoped,
  // so a threshold row there would leak across tenants — see area 03).
  //
  // The trace-eval overlay DOES seed default deterministic eval assertions: these
  // are real per-(tenant, organization) `agent_eval_assertions` rows (properly
  // tenant-scoped, unlike module_configs), so a stock tenant evaluates runs out
  // of the box. Idempotent — re-running creates nothing new.
  seedDefaults: async (ctx) => {
    await seedDefaultEvalAssertions(ctx.em, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })

    // Per-agent presentation icons → `agent_settings`. Idempotent: only inserts
    // rows for agent ids that have none yet, so a tenant's later edits survive
    // re-running setup. Gives a stock tenant recognisable agent glyphs (instead
    // of initials) out of the box across the agents list + overview trust card.
    await seedDefaultAgentIcons(ctx.em, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })

    // Wave 3, Phase 4: sync the per-capability grounding guardrail SETS to
    // `agent_guardrail_sets`, content-hash idempotent (re-run with no body change
    // writes nothing; editing a body produces a new append-only version). The
    // synced `version` is recorded on every grounding AgentGuardrailCheck.
    await syncGroundingSets(ctx.em, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })

    // Output-integrity sets (`i1-…` content hash of each agent's declared rules)
    // live in the same table, append-only per version. Best-effort: agent loading
    // must not abort tenant init; the native runner also syncs a set on first use.
    try {
      const { ensureAgentsLoaded, listAgentEntries } = await import('./lib/sdk/defineAgent')
      await ensureAgentsLoaded()
      await syncIntegritySets(
        ctx.em,
        { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
        listAgentEntries(),
      )
    } catch (error) {
      logger.warn('failed to sync integrity guardrail sets', {
        error: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.integrity_set_sync_failed',
      })
    }

    await syncDeclaredAgentPrincipals(ctx)

    // F2: register the per-org metric-rollup interval job. Best-effort + guarded
    // — a deployment without the scheduler module is a safe no-op, and a
    // scheduler failure must not abort tenant init for every other module. The
    // schedule id is a deterministic uuid so re-runs upsert idempotently.
    await ensureAgentSchedules(ctx)
  },

  onOrganizationCreated: async (ctx) => {
    await syncDeclaredAgentPrincipals(ctx)
    await ensureAgentSchedules(ctx)
  },

  // Gated demo seed (skipped with --no-examples). Idempotent + tenant-scoped:
  // lands the demo workflow definition and 2 demo deals (via the audited
  // customers command path), and verifies the code-defined `deals.health_check`
  // agent resolves. Re-running creates nothing new.
  seedExamples: async (ctx) => {
    await seedAgentOrchestratorExamples(ctx.em, ctx.container, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })
  },
}

export default setup
