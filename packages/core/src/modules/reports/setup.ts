import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { InitSetupContext, ModuleSetupConfig, TenantSetupContext } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ReportFolder, ReportSchedule } from './data/entities'
import { REPORTS_MATERIALIZE_REFRESH_QUEUE, REPORTS_SCHEDULE_RUNNER_QUEUE } from './lib/queues'
import { REPORTS_EXECUTIONS_PRUNE_QUEUE } from './lib/prune'
import { computeNextRunAt, parseCadence } from './lib/schedule-cadence'

const logger = createLogger('reports').child({ component: 'setup' })

const PUBLIC_ROOT_NAME = 'Public'

async function ensurePublicRoot(ctx: TenantSetupContext): Promise<void> {
  const em = ctx.em as EntityManager
  const existing = await em.findOne(ReportFolder, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    parentFolderId: null,
    kind: 'public',
    deletedAt: null,
  } as Record<string, unknown>)
  if (existing) return
  const folder = em.create(ReportFolder, {
    organizationId: ctx.organizationId,
    tenantId: ctx.tenantId,
    parentFolderId: null,
    ownerUserId: null,
    kind: 'public',
    name: PUBLIC_ROOT_NAME,
    position: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  em.persist(folder)
  await em.flush()
}

type SchedulerRegistration = {
  id: string
  name: string
  description?: string
  scopeType: 'system' | 'organization' | 'tenant'
  tenantId?: string
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone?: string
  targetType: 'queue' | 'command'
  targetQueue?: string
  targetPayload?: unknown
  sourceType?: 'user' | 'module'
  sourceModule?: string
  isEnabled?: boolean
}

type SchedulerServiceLike = { register: (registration: SchedulerRegistration) => Promise<void> }

/** `scheduled_jobs.id` is a uuid: hash the stable key so re-registration upserts. */
export function stableScheduleUuid(stableKey: string): string {
  const hex = createHash('sha256').update(stableKey).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** Runner tick in seconds (`OM_REPORTS_SCHEDULE_TICK_S`, default 60, min 30). */
export function readScheduleTickSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.OM_REPORTS_SCHEDULE_TICK_S ?? '', 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return 60
  return Math.max(30, parsed)
}

export function buildReportsSchedulerRegistrations(tenantId: string, tickSeconds: number): SchedulerRegistration[] {
  return [
    {
      id: stableScheduleUuid(`reports:schedule-runner:${tenantId}`),
      name: 'Reports schedule runner',
      description: `Every ${tickSeconds}s, enqueue report schedules whose next run is due.`,
      scopeType: 'tenant',
      tenantId,
      scheduleType: 'interval',
      scheduleValue: `${tickSeconds}s`,
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: REPORTS_SCHEDULE_RUNNER_QUEUE,
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'reports',
      isEnabled: true,
    },
    {
      id: stableScheduleUuid(`reports:executions-prune:${tenantId}`),
      name: 'Reports executions prune',
      description: 'Daily retention pass over report executions.',
      scopeType: 'tenant',
      tenantId,
      scheduleType: 'cron',
      scheduleValue: '17 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: REPORTS_EXECUTIONS_PRUNE_QUEUE,
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'reports',
      isEnabled: true,
    },
    {
      id: stableScheduleUuid(`reports:materialize-refresh:${tenantId}`),
      name: 'Reports materialisation refresh',
      description: `Every ${tickSeconds}s, refresh materialised report results that are due.`,
      scopeType: 'tenant',
      tenantId,
      scheduleType: 'interval',
      scheduleValue: `${tickSeconds}s`,
      targetType: 'queue',
      targetQueue: REPORTS_MATERIALIZE_REFRESH_QUEUE,
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'reports',
      isEnabled: true,
    },
  ]
}

/**
 * Advance enabled schedules whose `next_run_at` is in the past (or unset) to
 * their next future occurrence, so enabling the runner never fires a
 * catch-up burst of stale occurrences.
 */
export async function advanceStaleSchedules(em: EntityManager, tenantId: string, now: Date = new Date()): Promise<number> {
  const stale = await em.find(ReportSchedule, {
    tenantId,
    enabled: true,
    deletedAt: null,
    $or: [{ nextRunAt: null }, { nextRunAt: { $lt: now } }],
  } as Record<string, unknown>)
  let advanced = 0
  for (const schedule of stale) {
    const cadence = parseCadence(schedule.cadence)
    if (!cadence) continue
    schedule.nextRunAt = computeNextRunAt(cadence, now, schedule.timezone || 'UTC')
    advanced += 1
  }
  if (advanced > 0) await em.flush()
  return advanced
}

async function registerSchedulerJobs(ctx: InitSetupContext): Promise<void> {
  const container = ctx.container as { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown } | undefined
  if (!container || typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) return
  const schedulerService = container.resolve('schedulerService') as SchedulerServiceLike
  try {
    await advanceStaleSchedules(ctx.em as EntityManager, ctx.tenantId)
  } catch (error) {
    logger.warn('Failed to advance stale report schedules', { error })
  }
  for (const registration of buildReportsSchedulerRegistrations(ctx.tenantId, readScheduleTickSeconds())) {
    try {
      await schedulerService.register(registration)
    } catch (error) {
      logger.warn('Failed to register reports scheduler job', { id: registration.id, error })
    }
  }
}

async function seedDefaults(ctx: InitSetupContext): Promise<void> {
  await ensurePublicRoot(ctx)
  await registerSchedulerJobs(ctx)
}

async function seedExamples(ctx: InitSetupContext): Promise<void> {
  await ensurePublicRoot(ctx)
  const { seedReportExamples } = await import('./lib/seed-examples')
  const { translate } = await resolveTranslations()
  await seedReportExamples({
    em: ctx.em as EntityManager,
    container: ctx.container,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    translate: (key, fallback) => translate(key, fallback),
  })
}

export const setup: ModuleSetupConfig = {
  onTenantCreated: ensurePublicRoot,
  seedDefaults,
  seedExamples,
  defaultRoleFeatures: {
    admin: [
      'reports.view',
      'reports.author',
      'reports.share',
      'reports.schedule',
      'reports.export',
      'reports.embed.manage',
      'reports.materialize',
      'reports.dashboard.run_as',
      'reports.dashboard.view_as',
      'reports.admin',
    ],
    employee: [
      'reports.view',
      'reports.author',
      'reports.schedule',
      'reports.export',
    ],
  },
}

export default setup
