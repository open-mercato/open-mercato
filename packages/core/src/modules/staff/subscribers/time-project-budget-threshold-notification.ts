import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { NotificationSeverity } from '@open-mercato/shared/modules/notifications/types'
import { resolveNotificationService } from '../../notifications/lib/notificationService'
import {
  buildFeatureNotificationFromType,
  buildNotificationFromType,
} from '../../notifications/lib/notificationBuilder'
import { notificationTypes } from '../notifications'
import { emitStaffEvent } from '../events'
import { matchingOrganizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { MANAGE_PROJECTS_FEATURE } from '../lib/time-tracking/access'
import {
  computeProjectFinancials,
  resolveProjectAmountDecimalPlaces,
} from '../lib/timesheets-projects/computeProjectFinancials'
import { FULL_BUDGET_PERCENT, evaluateBudgetThreshold } from '../lib/timesheets-projects/budgetThreshold'
import {
  claimBudgetThresholdAlert,
  loadTimeProjectBudgetStateForEntry,
} from '../lib/timesheets-projects/budgetThresholdState'

const logger = createLogger('staff').child({ component: 'subscribers/time-project-budget-threshold' })

const NOTIFICATION_TYPE = 'staff.timesheets.time_project.budget_threshold_reached'
const PROJECTS_LIST_HREF = '/backend/staff/time-tracking/projects'

/**
 * Every write that can move a project's logged minutes or cost travels as a
 * `staff.timesheets.time_entry.*` event, but not all of them by the same route:
 *
 *  - create / update / delete (soft) are emitted by the time-entry **commands**
 *    through `staffTimeEntryCrudEvents` (`lib/crud.ts`), which the CRUD route and
 *    `/copy-day` and `/[id]/duplicate` all drive;
 *  - `/bulk` emits the same config itself, once per changed row, because it writes
 *    through the EntityManager instead of the command bus;
 *  - the timer transitions emit `…timer_started` / `…timer_stopped` explicitly.
 *
 * All of those carry the `{ id, tenantId, organizationId }` payload this handler
 * needs. The batch-level members of the family — `…bulk_updated`, `…locked`,
 * `…unlocked` — deliberately carry no `id` and fall out at the guard below, because
 * the per-row events of the same write already covered every affected project.
 *
 * Subscribing to the family rather than three exact ids is what keeps a future write
 * path from silently skipping the budget check.
 *
 * `persistent: true`: this ends in a user-visible alert about money and hours
 * already spent. It has to survive a worker restart and be retried on failure — an
 * ephemeral subscription would drop the alert whenever the process handling the
 * entry write went away, and nothing would ever raise it again.
 */
export const metadata = {
  event: 'staff.timesheets.time_entry.*',
  persistent: true,
  id: 'staff:time-project-budget-threshold-notification',
}

export type TimeEntryWritePayload = {
  id?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

export function buildBudgetThresholdLinkHref(timeProjectId: string): string {
  return `${PROJECTS_LIST_HREF}/${encodeURIComponent(timeProjectId)}`
}

/**
 * One group key per project AND threshold, so the 80% alert and the 100% alert are
 * two separate items in the bell, while a retry of the same crossing refreshes the
 * existing item instead of stacking a duplicate.
 */
export function buildBudgetThresholdGroupKey(input: {
  timeProjectId: string
  thresholdPercent: number
}): string {
  return `staff:time-project-budget:${input.timeProjectId}:${input.thresholdPercent}`
}

export function resolveBudgetThresholdSeverity(thresholdPercent: number): NotificationSeverity {
  return thresholdPercent >= FULL_BUDGET_PERCENT ? 'error' : 'warning'
}

export default async function handle(payload: TimeEntryWritePayload, ctx: ResolverContext) {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('notifications')) return
  let releaseClaim: (() => Promise<boolean>) | undefined
  try {
    const timeEntryId = payload?.id ?? null
    const tenantId = payload?.tenantId ?? null
    const organizationId = payload?.organizationId ?? null
    if (!timeEntryId || !tenantId || !organizationId) return

    const typeDef = notificationTypes.find((type) => type.type === NOTIFICATION_TYPE)
    if (!typeDef) return

    const em = (ctx.resolve('em') as EntityManager).fork()
    const project = await loadTimeProjectBudgetStateForEntry({ em, tenantId, organizationId, timeEntryId })
    if (!project) return
    // A project without a budget never notifies. It is also the common case, so it
    // exits before the aggregate query — unless a stale marker from a budget that
    // has since been switched off still needs clearing.
    if (project.budgetKind === 'none' && project.budgetAlertedAtPercent === null) return

    const amountDecimalPlacesByProjectId = await resolveProjectAmountDecimalPlaces(
      ctx,
      [{ id: project.timeProjectId, currencyCode: project.currencyCode }],
      { tenantId, organizationId },
    )
    const financials = await computeProjectFinancials({
      em,
      tenantId,
      organizationId,
      projectIds: [project.timeProjectId],
      hourlyRateByProjectId: new Map([[project.timeProjectId, project.hourlyRateExact ?? project.hourlyRate]]),
      amountDecimalPlacesByProjectId,
    })
    const totals = financials.get(project.timeProjectId)

    const evaluation = evaluateBudgetThreshold({
      budgetKind: project.budgetKind,
      budgetValue: project.budgetValue,
      budgetWarnAtPercent: project.budgetWarnAtPercent,
      budgetAlertedAtPercent: project.budgetAlertedAtPercent,
      totalMinutes: totals?.totalMinutes ?? 0,
      cost: totals?.cost ?? null,
      currencyCode: project.currencyCode,
    })

    if (!evaluation.shouldPersistAlertedAt) return

    // Only the worker that claims this band delivers the alert. Release the
    // same band on failure so a persistent retry can deliver it.
    const claimed = await claimBudgetThresholdAlert({
      em,
      tenantId,
      organizationId,
      timeProjectId: project.timeProjectId,
      expectedAlertedAtPercent: project.budgetAlertedAtPercent,
      nextAlertedAtPercent: evaluation.nextAlertedAtPercent,
    })
    if (!claimed) return

    const thresholdPercent = evaluation.crossedThresholdPercent
    // The marker moved down (usage fell back under the band it was raised for) or
    // the budget was switched off. Nothing to announce; the reset is the point.
    if (thresholdPercent === null) return
    releaseClaim = () => claimBudgetThresholdAlert({
      em, tenantId, organizationId, timeProjectId: project.timeProjectId,
      expectedAlertedAtPercent: evaluation.nextAlertedAtPercent,
      nextAlertedAtPercent: project.budgetAlertedAtPercent,
    })

    // This event is `clientBroadcast: true`, and the DOM Event Bridge filters only by
    // tenant and organization — every signed-in user of the organization receives the
    // payload, whether or not they hold `staff.timesheets.rates.view`. An `amount`
    // budget states money (`budgetValue` is the contract value, `usedValue` the cost
    // burned against it), so those two are carried only for an `hours` budget, exactly
    // as `/my-work` withholds an amount budget from a caller who may not see money.
    // The percentages are not money and are what a live budget badge actually renders.
    const budgetIsMoney = evaluation.kind === 'amount'
    await emitStaffEvent(
      'staff.timesheets.time_project.budget_threshold_reached',
      {
        id: project.timeProjectId,
        timeProjectId: project.timeProjectId,
        tenantId,
        organizationId,
        thresholdPercent,
        percent: evaluation.percent,
        budgetKind: evaluation.kind,
        ...(budgetIsMoney ? {} : { budgetValue: evaluation.budgetValue, usedValue: evaluation.usedValue }),
      },
      { persistent: true, ...matchingOrganizationEventScope(ctx, { tenantId, organizationId }) },
    )

    const notificationService = resolveNotificationService(ctx)
    const scope = { tenantId, organizationId }
    const severity = resolveBudgetThresholdSeverity(thresholdPercent)
    const commonOptions = {
      bodyVariables: {
        projectName: project.name || project.timeProjectId,
        percent: String(evaluation.percent ?? 0),
        thresholdPercent: String(thresholdPercent),
      },
      sourceEntityType: 'staff:time_project',
      sourceEntityId: project.timeProjectId,
      linkHref: buildBudgetThresholdLinkHref(project.timeProjectId),
      groupKey: buildBudgetThresholdGroupKey({ timeProjectId: project.timeProjectId, thresholdPercent }),
    }

    // Manage-feature holders are resolved through the notification service's feature
    // fan-out, which matches grants with the shared feature policy — a `staff.*`
    // wildcard counts — and then re-checks each candidate against this organization
    // through the RBAC service.
    const featureNotifications = await notificationService.createForFeature(
      {
        ...buildFeatureNotificationFromType(typeDef, {
          ...commonOptions,
          requiredFeature: MANAGE_PROJECTS_FEATURE,
        }),
        severity,
        restrictRecipientsToOrganization: true,
      },
      scope,
    )

    const ownerUserId = project.ownerUserId
    if (!ownerUserId) return
    const ownerAlreadyNotified = featureNotifications.some(
      (notification) => notification?.recipientUserId === ownerUserId,
    )
    if (ownerAlreadyNotified) return

    // The owner is notified even without the manage feature — it is their project's
    // budget. An owner who has left the scope is not an error worth failing on.
    try {
      await notificationService.create(
        {
          ...buildNotificationFromType(typeDef, { ...commonOptions, recipientUserId: ownerUserId }),
          severity,
        },
        scope,
      )
    } catch (err) {
      if (!isCrudHttpError(err) || err.status !== 404) throw err
      logger.warn('Skipped the budget threshold notification for an out-of-scope project owner', {
        subscriber: metadata.id,
        timeProjectId: project.timeProjectId,
        err,
      })
    }
  } catch (err) {
    if (releaseClaim) {
      await releaseClaim().catch(releaseError => {
        getTelemetryRuntime()?.reportError(releaseError, { module: 'staff', code: 'staff.budget_claim_release_failed' })
      })
    }
    logger.error('Failed to evaluate the time project budget threshold', {
      subscriber: metadata.id,
      err,
    })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.time_project_budget_threshold_notification_failed' })
    throw err
  }
}
