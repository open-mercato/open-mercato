import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createHash } from 'node:crypto'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerAiAssistantRetentionSchedule } from './lib/retention'

const logger = createLogger('ai_assistant')

const PENDING_ACTION_CLEANUP_SCHEDULE_KEY = 'ai_assistant:pending-action-cleanup'
const TOKEN_USAGE_PRUNE_SCHEDULE_KEY = 'ai_assistant:token-usage-prune'
const AGENT_RUN_PRUNE_SCHEDULE_KEY = 'ai_assistant:agent-run-prune'

function stableScheduleUuid(stableKey: string): string {
  const hex = createHash('sha256').update(stableKey).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

const PENDING_ACTION_CLEANUP_SCHEDULE_ID = stableScheduleUuid(PENDING_ACTION_CLEANUP_SCHEDULE_KEY)
const TOKEN_USAGE_PRUNE_SCHEDULE_ID = stableScheduleUuid(TOKEN_USAGE_PRUNE_SCHEDULE_KEY)
const AGENT_RUN_PRUNE_SCHEDULE_ID = stableScheduleUuid(AGENT_RUN_PRUNE_SCHEDULE_KEY)

type ModuleSchedulerServiceLike = {
  ensureModuleSchedule?: (registration: Record<string, unknown>) => Promise<void>
  register: (registration: Record<string, unknown>) => Promise<void>
}

async function ensureAiAssistantSystemSchedule(
  container: import('awilix').AwilixContainer | undefined,
  registration: Record<string, unknown>,
  label: string,
): Promise<void> {
  if (!container) return
  let schedulerService: ModuleSchedulerServiceLike | undefined
  try {
    schedulerService = container.resolve('schedulerService')
  } catch {
    schedulerService = undefined
  }
  if (!schedulerService) return
  try {
    if (typeof schedulerService.ensureModuleSchedule === 'function') {
      await schedulerService.ensureModuleSchedule(registration)
    } else {
      await schedulerService.register(registration)
    }
  } catch (error) {
    reportTelemetryError(error, { module: 'ai_assistant', code: 'ai_assistant.schedule_registration_failed' })
    logger.warn(`Failed to register ${label} schedule`, { err: error })
  }
}

/**
 * System-scoped recurring schedule: every 5 minutes, enqueue a job to the
 * `ai-pending-action-cleanup` queue so the worker can sweep rows whose TTL
 * elapsed without any confirm/cancel activity (Step 5.12). Uses
 * `ensureModuleSchedule` so repeated tenant/org bootstraps preserve operator
 * pause state and pending deadlines.
 */
async function ensurePendingActionCleanupSchedule(
  container: import('awilix').AwilixContainer | undefined,
): Promise<void> {
  await ensureAiAssistantSystemSchedule(
    container,
    {
      id: PENDING_ACTION_CLEANUP_SCHEDULE_ID,
      name: 'AI pending-action cleanup',
      description:
        'Sweep pending AI mutation approvals whose TTL elapsed without confirm/cancel and flip them to expired.',
      scopeType: 'system',
      scheduleType: 'interval',
      scheduleValue: '5m',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: 'ai-pending-action-cleanup',
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'ai_assistant',
      isEnabled: true,
    },
    'pending-action cleanup',
  )
}

/**
 * System-scoped daily schedule: enqueue a job to the `ai-token-usage-prune`
 * queue to prune events older than the retention window and reconcile the
 * daily rollup session counts.
 *
 * Phase 6.4 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
async function ensureTokenUsagePruneSchedule(
  container: import('awilix').AwilixContainer | undefined,
): Promise<void> {
  await ensureAiAssistantSystemSchedule(
    container,
    {
      id: TOKEN_USAGE_PRUNE_SCHEDULE_ID,
      name: 'AI token-usage prune',
      description:
        'Delete ai_token_usage_events rows older than AI_TOKEN_USAGE_EVENTS_RETENTION_DAYS (default 90) and reconcile session_count on the daily rollup.',
      scopeType: 'system',
      scheduleType: 'interval',
      scheduleValue: '24h',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: 'ai-token-usage-prune',
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'ai_assistant',
      isEnabled: true,
    },
    'token-usage prune',
  )
}

/**
 * System-scoped daily schedule: enqueue a job to the `ai-agent-run-prune`
 * queue to hard-delete agent runs older than the retention window and runs
 * soft-deleted together with their conversation.
 */
async function ensureAgentRunPruneSchedule(
  container: import('awilix').AwilixContainer | undefined,
): Promise<void> {
  await ensureAiAssistantSystemSchedule(
    container,
    {
      id: AGENT_RUN_PRUNE_SCHEDULE_ID,
      name: 'AI agent-run prune',
      description:
        'Delete ai_agent_runs rows (with their steps and tool calls) older than AI_AGENT_RUNS_RETENTION_DAYS (default 30) or soft-deleted with their conversation.',
      scopeType: 'system',
      scheduleType: 'interval',
      scheduleValue: '24h',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: 'ai-agent-run-prune',
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'ai_assistant',
      isEnabled: true,
    },
    'agent-run prune',
  )
}

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: [
      'ai_assistant.view',
      'ai_assistant.settings.manage',
      'ai_assistant.conversations.manage',
      'ai_assistant.conversations.share',
      'ai_assistant.mcp.serve',
      'ai_assistant.tools.list',
      'ai_assistant.mcp_servers.view',
      'ai_assistant.mcp_servers.manage',
      'ai_assistant.pending_actions.approve',
      'ai_assistant.runs.view',
      'ai_assistant.runs.view_all',
    ],
    employee: ['ai_assistant.view', 'ai_assistant.conversations.share', 'ai_assistant.runs.view'],
  },

  async seedDefaults({ container }) {
    await ensurePendingActionCleanupSchedule(container)
    await ensureTokenUsagePruneSchedule(container)
    await ensureAgentRunPruneSchedule(container)
    try {
      await registerAiAssistantRetentionSchedule(container)
    } catch (error) {
      logger.warn('Failed to register AI assistant operational retention schedule', { err: error })
    }
  },
}

export default setup
