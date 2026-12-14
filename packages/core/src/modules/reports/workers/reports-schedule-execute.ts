import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { Dataset, ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { defaultLocale } from '@open-mercato/shared/lib/i18n/config'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ReportExecution, ReportSchedule } from '../data/entities'
import { ScheduledReportEmail } from '../emails/ScheduledReportEmail'
import { emitReportsEvent } from '../events'
import { resolveAccessForUser, type ReportsAccess } from '../lib/access'
import { hashParams } from '../lib/async-run'
import { loadDataset } from '../lib/datasets-registry'
import { buildEmailAttachments } from '../lib/email-attachments'
import { executeReport, readBackgroundAggregateTimeoutMs, type ExecutionResult } from '../lib/execute'
import { exportDetailsOption } from '../lib/export-build'
import {
  humanizeHeader,
  isReportExportFormat,
  PDF_CONTENT_TYPE,
  serializeReportResult,
  type ReportExportFormat,
  type ReportSerializedExport,
} from '../lib/export'
import { renderReportResultPdf } from '../lib/export-job'
import { readPdfMaxRows } from '../lib/pdf/report-pdf'
import { storeScheduleLinkFiles, type ScheduleDownloadLink } from '../lib/schedule-files'
import { FieldAclDeniedError } from '../lib/field-redact'
import { isAggregateUserError } from '../lib/sql/errors'
import { isReportsAdmin } from '../lib/folder-acl'
import { columnHeaderLabel, findColumn, formatReportValue } from '../lib/format'
import { notifyReportsUser } from '../lib/notify'
import { alertMeasureVariables, failureReasonKey } from '../lib/notification-copy'
import { hasReportFeature } from '../lib/feature-access'
import { resolveScheduleRecipients } from '../lib/recipients'
import { planRecipientDelivery, type RecipientEvaluation } from '../lib/schedule-delivery'
import { canRunReport, loadScopedReport } from '../lib/report-access'
import { parseCadence, computeNextRunAt, nextRunAtClaimMatch } from '../lib/schedule-cadence'
import { REPORTS_SCHEDULE_EXECUTE_QUEUE, type ScheduleExecuteJob } from '../lib/queues'
import { alertConditionSchema, type AlertCondition } from '../data/validators'
import {
  alertChannels,
  alertMeasuresOf,
  evaluateAlertCondition,
  readAlertState,
  type AlertState,
} from '../lib/alert-condition'
import { definitionGroupKeys } from '../lib/execute'
import { datasetRowScope } from '../lib/visibility'
import { reportTimeZone } from '../lib/report-timezone'

const logger = createLogger('reports').child({ component: 'workers/schedule-execute' })

export const metadata = {
  queue: REPORTS_SCHEDULE_EXECUTE_QUEUE,
  id: 'reports:schedule-execute',
  concurrency: 3,
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
}

export const MAX_SCHEDULE_FAILURES = 3
const PREVIEW_ROWS = 10

/** Base retry delay; doubles per consecutive failure (15 min, 30 min, …). */
export const SCHEDULE_RETRY_BASE_MS = 15 * 60 * 1000

/**
 * Exponential backoff for a failed run, never later than the next regular
 * occurrence (a regular run is itself the retry).
 */
export function computeRetryAt(now: Date, failureCount: number, nextRegularRun: Date | null): Date {
  const delay = SCHEDULE_RETRY_BASE_MS * 2 ** Math.max(0, failureCount - 1)
  const retry = new Date(now.getTime() + delay)
  if (nextRegularRun && nextRegularRun.getTime() < retry.getTime()) return nextRegularRun
  return retry
}

export class ScheduleRunError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** A policy violation retrying cannot fix: the schedule is disabled at once and the owner notified. */
export class DisableScheduleError extends ScheduleRunError {}

/** Stored condition, or null when absent / unreadable (an unreadable condition never blocks delivery silently: it fails the run). */
export function readScheduleCondition(raw: unknown): AlertCondition | null {
  if (raw === null || raw === undefined) return null
  const parsed = alertConditionSchema.safeParse(raw)
  if (!parsed.success) throw new DisableScheduleError('alert_condition_invalid')
  return parsed.data
}

async function translateFailureReason(code: string): Promise<string> {
  try {
    const translate = createFallbackTranslator(await loadDictionary(defaultLocale))
    return translate(failureReasonKey('reports.schedule_failed', code), code)
  } catch {
    return code
  }
}

function appBaseUrl(): string | null {
  const raw = process.env.APP_URL ?? process.env.NEXT_PUBLIC_APP_URL
  return raw ? raw.replace(/\/+$/, '') : null
}

export function buildPreviewTable(
  result: ExecutionResult,
  locale: string,
  timeZone: string,
  translate: (key: string, fallback: string) => string,
): { headers: string[]; rows: string[][] } {
  const keys = result.meta.fields ?? (result.rows[0] ? Object.keys(result.rows[0]) : [])
  return {
    headers: keys.map((key) => columnHeaderLabel(key, findColumn(result.meta.columns, key), translate)),
    rows: result.rows.slice(0, PREVIEW_ROWS).map((row) =>
      keys.map((key) =>
        formatReportValue(row[key], findColumn(result.meta.columns, key), { locale, timeZone, translate, row, fkLabels: result.meta.fkLabels }),
      ),
    ),
  }
}

/**
 * Run one due schedule and email the result.
 *
 * Execution identity (decision D8): with `run_as = 'recipient'` (default)
 * the report runs once per recipient identity with that user's live ACL
 * (role recipients expand to users; `rowScope: 'organization'` datasets
 * share one run per feature set). Recipients without `reports.view`,
 * folder access, dataset visibility or field access are skipped and listed
 * in the owner's delivery notification. `run_as = 'owner'` (reports.admin
 * only) runs once as the owner and may include external addresses. A
 * recipient-mode schedule of a non-admin owner that still lists external
 * addresses is disabled with an owner notification. The owner must still
 * be able to run the report, else the run fails closed (failure count +
 * owner notification after `MAX_SCHEDULE_FAILURES`).
 *
 * Exactly-once per occurrence: the worker claims the run by atomically
 * advancing `next_run_at` from the value it read; a concurrent or
 * re-enqueued job loses the claim and exits. Failures retry with
 * exponential backoff (`computeRetryAt`).
 */
export default async function handle(
  job: { payload: ScheduleExecuteJob },
  ctx: HandlerContext,
): Promise<void> {
  const { scheduleId, tenantId, organizationId } = job.payload
  const scope = { tenantId, organizationId }
  const em = (ctx.resolve('em') as EntityManager).fork()
  const schedule = await em.findOne(ReportSchedule, {
    id: scheduleId,
    tenantId,
    organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
  if (!schedule || !schedule.enabled) return

  if (job.payload.runAt && schedule.nextRunAt) {
    const jobRunAt = new Date(job.payload.runAt).getTime()
    if (schedule.nextRunAt.getTime() > jobRunAt) return
  }

  // Atomic claim: advance next_run_at only if it still holds the value we
  // read. A concurrent worker (or a re-enqueue from the next runner tick)
  // loses the race and exits, so a slow run is never delivered twice.
  const now = new Date()
  const claimedFrom = schedule.nextRunAt ?? null
  const parsedCadence = parseCadence(schedule.cadence)
  const nextRegularRun = parsedCadence ? computeNextRunAt(parsedCadence, now, schedule.timezone) : null
  const claimed = await em.nativeUpdate(
    ReportSchedule,
    { id: schedule.id, tenantId, organizationId, nextRunAt: nextRunAtClaimMatch(claimedFrom) } as Record<string, unknown>,
    { nextRunAt: nextRegularRun } as Record<string, unknown>,
  )
  if (claimed === 0) return
  schedule.nextRunAt = nextRegularRun
  const report = await loadScopedReport(em, schedule.reportId, scope)
  const ownerUserId = schedule.ownerUserId ?? report?.ownerUserId ?? null
  const params = (schedule.paramsJson as Record<string, unknown> | undefined) ?? {}
  const execution = em.create(ReportExecution, {
    organizationId,
    tenantId,
    reportId: schedule.reportId,
    scheduleId: schedule.id,
    requestedByUserId: ownerUserId,
    paramsHash: hashParams(params),
    status: 'running',
    startedAt: now,
    createdAt: now,
  })
  em.persist(execution)
  await em.flush()

  const started = Date.now()
  try {
    if (!report) throw new ScheduleRunError('report_not_found')
    if (!ownerUserId) throw new ScheduleRunError('schedule_owner_missing')
    const ownerId = ownerUserId
    const ownerAccess = await resolveAccessForUser(ctx, em, ownerUserId, scope)
    if (!(await canRunReport(em, report, ownerAccess))) throw new ScheduleRunError('report_access_denied')
    const ownerIsAdmin = isReportsAdmin(ownerAccess.userFeatures)
    const runAs = schedule.runAs === 'owner' ? 'owner' : 'recipient'
    if (runAs === 'owner' && !ownerIsAdmin) throw new ScheduleRunError('run_as_owner_requires_admin')

    const recipients = await resolveScheduleRecipients(em, schedule.recipientsJson, scope)
    if (runAs === 'recipient' && recipients.externalEmails.length > 0 && !ownerIsAdmin) {
      throw new DisableScheduleError('external_recipients_not_allowed')
    }

    const definition = report.definitionJson as ReportDefinition
    const condition = readScheduleCondition(schedule.conditionJson)
    const alertMeasure = condition ? alertMeasuresOf(definition).find((measure) => measure.alias === condition.measure) ?? null : null
    if (condition && !alertMeasure) throw new DisableScheduleError('alert_measure_missing')
    const channels = alertChannels(condition)
    const previousAlertState = readAlertState(schedule.lastConditionValue)
    const nextAlertState: AlertState = {}
    const alertGroupKeys = definition.type === 'flat_list' ? [] : definitionGroupKeys(definition)
    let triggeredGroups = 0
    let inAppNotified = 0
    // Distinct recipients reached by any channel (email or in-app), for the delivery summary.
    const reachedRecipients = new Set<string>()
    const emailByUserId = new Map(recipients.users.map((user) => [user.userId, user.email.trim().toLowerCase()]))
    const requestedFormats = (schedule.formatsJson as unknown[] | undefined) ?? ['csv']
    const wantsPdf = requestedFormats.includes('pdf')
    const formats = requestedFormats.filter(isReportExportFormat) as ReportExportFormat[]
    const runFor = async (access: ReportsAccess, dataset: Dataset) =>
      executeReport(ctx.resolve('queryEngine') as QueryEngine, {
        dataset,
        definition,
        userFeatures: access.userFeatures,
        userId: access.userId,
        tenantId,
        organizationId,
        params,
        parameterDefs: (report.parametersJson as ParameterDef[] | undefined) ?? undefined,
        now,
        readAllPages: true,
        aggregateDeps: { em, container: ctx },
        timeoutMs: readBackgroundAggregateTimeoutMs(),
        // The schedule's own zone, like snapshot capture: buckets and relative dates match the email.
        timezone: reportTimeZone(schedule.timezone),
        ...exportDetailsOption(definition, schedule.exportDetails === true),
      })

    const dict = await loadDictionary(defaultLocale)
    const translate = createFallbackTranslator(dict)
    const timeZone = schedule.timezone || 'UTC'
    const baseUrl = appBaseUrl()
    const reportUrl = baseUrl ? `${baseUrl}/backend/reports/${report.id}` : undefined

    let attempted = 0
    let delivered = 0
    let maxRows = 0
    const deliver = async (
      result: ExecutionResult,
      emails: readonly string[],
      group: { access: ReportsAccess; dataset: Dataset; recipientUserIds: readonly string[] },
    ) => {
      maxRows = Math.max(maxRows, result.rows.length)
      const rowFormats = formats.length || wantsPdf ? formats : (['csv'] as ReportExportFormat[])
      const artifacts: ReportSerializedExport[] = rowFormats.map((format) =>
        serializeReportResult(definition, result, format, { sheetName: report.name, translate, timeZone }),
      )
      if (wantsPdf) {
        const pdf = await renderReportResultPdf({
          ctx,
          em,
          report,
          dataset: group.dataset,
          access: group.access,
          result,
          total: result.total,
          params,
          translate,
          locale: defaultLocale,
          timeZone,
          asOf: now,
          maxRows: readPdfMaxRows(),
        })
        artifacts.push({ body: pdf.body, contentType: PDF_CONTENT_TYPE, fileExtension: 'pdf' })
      }
      const { attachments, omitted, omittedArtifacts, baseName } = buildEmailAttachments(report.name, artifacts)
      const downloadLinks: ScheduleDownloadLink[] = baseUrl
        ? await storeScheduleLinkFiles({
            container: ctx,
            em,
            baseUrl,
            baseName,
            artifacts: omittedArtifacts,
            scope,
            reportId: report.id,
            scheduleId: schedule.id,
            ownerUserId: ownerId,
            recipientUserIds: group.recipientUserIds,
            definition,
            paramsHash: hashParams(params),
            rowCount: result.rows.length,
          })
        : []
      const vars = { reportName: report.name, scheduleName: schedule.name, rows: String(result.total) }
      const interpolate = (text: string) => text.replace(/\{(\w+)\}/g, (_m, key: string) => vars[key as keyof typeof vars] ?? '')
      const subject = interpolate(translate('reports.email.scheduled.subject', '{scheduleName}: {reportName}'))
      const copy = {
        preview: interpolate(translate('reports.email.scheduled.preview', '{reportName} — scheduled delivery')),
        title: interpolate(translate('reports.email.scheduled.title', '{reportName}')),
        summary: interpolate(translate('reports.email.scheduled.summary', 'Your scheduled report "{scheduleName}" returned {rows} rows.')),
        attachmentsNote: omitted.length && downloadLinks.length === omitted.length
          ? translate('reports.email.scheduled.attachmentsLinked', 'Some files were too large to attach — download them with the links below (sign-in required).')
          : omitted.length
          ? translate('reports.email.scheduled.attachmentsOmitted', 'Some files were too large to attach — open the report in the app to download them.')
          : translate('reports.email.scheduled.attachmentsNote', 'The full result is attached.'),
        cta: translate('reports.email.scheduled.cta', 'Open report'),
        footer: translate('reports.email.scheduled.footer', 'You receive this email because you are a recipient of a scheduled report.'),
      }
      const previewTable = buildPreviewTable(result, defaultLocale, timeZone, translate)
      for (const to of emails) {
        attempted += 1
        try {
          await sendEmail({
            to,
            subject,
            react: ScheduledReportEmail({ copy, previewTable, reportUrl, downloadLinks }),
            attachments,
            tenantId,
            organizationId,
          })
          delivered += 1
          reachedRecipients.add(to.trim().toLowerCase())
        } catch (err) {
          logger.warn('Scheduled report email failed for one recipient', { scheduleId, err })
        }
      }
    }

    const formatObserved = (value: number | null) =>
      value === null ? '—' : new Intl.NumberFormat(defaultLocale, { maximumFractionDigits: 2 }).format(value)
    /**
     * Conditional alerts (spec 8): evaluate the condition on this identity's
     * own result; deliver (email and / or in-app) only when it triggers.
     */
    const deliverIfTriggered = async (
      identity: string,
      result: ExecutionResult,
      emails: readonly string[],
      group: { access: ReportsAccess; dataset: Dataset; recipientUserIds: readonly string[] },
    ) => {
      if (!condition || !alertMeasure) {
        await deliver(result, emails, group)
        return
      }
      const evaluation = evaluateAlertCondition({
        condition,
        measure: alertMeasure,
        rows: result.rows,
        groupKeys: alertGroupKeys,
        previous: previousAlertState[identity] ?? null,
        now,
      })
      nextAlertState[identity] = evaluation.state
      maxRows = Math.max(maxRows, result.rows.length)
      if (!evaluation.triggered) return
      triggeredGroups += 1
      if (channels.includes('email')) await deliver(result, emails, group)
      if (channels.includes('in_app')) {
        // The label the report page shows ("SUM · Value" or the author's alias), plus the codes
        // the in-app renderer rebuilds it from in the reader's locale.
        const measureField = alertMeasure.field ? group.dataset.fields?.find((field) => field.key === alertMeasure.field) : undefined
        const measureVariables = alertMeasureVariables(alertMeasure, measureField?.labelKey, translate)
        for (const userId of group.recipientUserIds) {
          await notifyReportsUser(
            ctx,
            'reports.alert_triggered',
            {
              recipientUserId: userId,
              bodyVariables: {
                scheduleName: schedule.name,
                reportName: report.name,
                ...measureVariables,
                value: formatObserved(evaluation.observed),
              },
              sourceEntityType: 'reports:report',
              sourceEntityId: report.id,
              groupKey: `reports:alert:${schedule.id}`,
            },
            scope,
          )
          inAppNotified += 1
          reachedRecipients.add(emailByUserId.get(userId) ?? `user:${userId}`)
        }
      }
    }

    const skipped: string[] = []
    if (runAs === 'owner') {
      const dataset = await loadDataset(report.datasetId, ownerAccess.userFeatures, { em, access: ownerAccess })
      if (!dataset) throw new ScheduleRunError('dataset_not_visible')
      const result = await runFor(ownerAccess, dataset)
      await deliverIfTriggered('owner', result, [...recipients.users.map((user) => user.email), ...recipients.externalEmails], {
        access: ownerAccess,
        dataset,
        recipientUserIds: recipients.users.map((user) => user.userId),
      })
    } else {
      skipped.push(...recipients.externalEmails)
      const evaluations: RecipientEvaluation[] = []
      const accessByUser = new Map<string, ReportsAccess>()
      const datasetByUser = new Map<string, Dataset>()
      for (const recipient of recipients.users) {
        const access = await resolveAccessForUser(ctx, em, recipient.userId, scope)
        const dataset =
          hasReportFeature(access.userFeatures, 'reports.view') && (await canRunReport(em, report, access))
            ? await loadDataset(report.datasetId, access.userFeatures, { em, access })
            : null
        if (dataset) {
          accessByUser.set(recipient.userId, access)
          datasetByUser.set(recipient.userId, dataset)
        }
        evaluations.push({ userId: recipient.userId, email: recipient.email, allowed: Boolean(dataset), userFeatures: access.userFeatures })
      }
      const firstDataset = datasetByUser.values().next().value as Dataset | undefined
      const plan = planRecipientDelivery(evaluations, firstDataset ? datasetRowScope(firstDataset) : undefined)
      skipped.push(...plan.skipped)
      for (const group of plan.groups) {
        const access = accessByUser.get(group.runAsUserId)
        const dataset = datasetByUser.get(group.runAsUserId)
        if (!access || !dataset) continue
        try {
          await deliverIfTriggered(group.runAsUserId, await runFor(access, dataset), group.emails, { access, dataset, recipientUserIds: group.userIds })
        } catch (err) {
          if (!(err instanceof FieldAclDeniedError)) throw err
          skipped.push(...group.emails)
        }
      }
    }
    if (attempted > 0 && delivered === 0) throw new ScheduleRunError('email_delivery_failed')

    if (condition) schedule.lastConditionValue = nextAlertState
    const alertSkipped = Boolean(condition) && triggeredGroups === 0
    execution.status = alertSkipped ? 'skipped' : 'completed'
    execution.completedAt = new Date()
    execution.rowCount = maxRows
    execution.durationMs = Date.now() - started
    schedule.failureCount = 0
    schedule.lastRunAt = new Date()
    await em.flush()
    if (alertSkipped) return
    if (condition) {
      await emitReportsEvent('reports.alert.triggered', {
        id: schedule.id,
        scheduleId: schedule.id,
        reportId: report.id,
        executionId: execution.id,
        measure: condition.measure,
        triggeredGroups,
        emailRecipients: delivered,
        inAppRecipients: inAppNotified,
        tenantId,
        organizationId,
      }, { persistent: true }).catch((err: unknown) => logger.warn('Failed to emit alert triggered event', { err }))
    }

    await emitReportsEvent('reports.schedule.delivered', {
      id: schedule.id,
      scheduleId: schedule.id,
      reportId: report.id,
      executionId: execution.id,
      recipients: reachedRecipients.size,
      skippedRecipients: skipped.length,
      droppedExternalRecipients: runAs === 'recipient' ? recipients.externalEmails.length : 0,
      tenantId,
      organizationId,
    }, { persistent: true }).catch((err: unknown) => logger.warn('Failed to emit schedule delivered event', { err }))
    await notifyReportsUser(
      ctx,
      'reports.schedule_delivered',
      {
        recipientUserId: ownerUserId,
        bodyVariables: {
          scheduleName: schedule.name,
          reportName: report.name,
          delivered: String(reachedRecipients.size),
          skipped: String(skipped.length),
          skippedRecipients: skipped.join(', '),
        },
        sourceEntityType: 'reports:schedule',
        sourceEntityId: schedule.id,
        groupKey: `reports:schedule-delivered:${schedule.id}`,
      },
      scope,
    )
  } catch (err) {
    const code =
      err instanceof ScheduleRunError
        ? err.code
        : err instanceof FieldAclDeniedError
          ? 'field_acl_denied'
          : isAggregateUserError(err)
            ? err.code
            : 'execution_failed'
    execution.status = 'failed'
    execution.completedAt = new Date()
    execution.durationMs = Date.now() - started
    execution.errorText = code
    schedule.failureCount = (schedule.failureCount ?? 0) + 1
    schedule.lastRunAt = new Date()
    const exhausted = err instanceof DisableScheduleError || schedule.failureCount >= MAX_SCHEDULE_FAILURES
    if (exhausted) {
      schedule.enabled = false
      schedule.nextRunAt = null
    } else {
      schedule.nextRunAt = computeRetryAt(new Date(), schedule.failureCount, nextRegularRun)
    }
    await em.flush()
    if (exhausted && ownerUserId) {
      await notifyReportsUser(
        ctx,
        'reports.schedule_failed',
        {
          recipientUserId: ownerUserId,
          // `reason` reads in the server default locale (email, other surfaces); the in-app
          // renderer translates `reasonCode` in the reader's locale.
          bodyVariables: { scheduleName: schedule.name, reason: await translateFailureReason(code), reasonCode: code },
          sourceEntityType: 'reports:schedule',
          sourceEntityId: schedule.id,
          groupKey: `reports:schedule-failed:${schedule.id}`,
        },
        scope,
      )
    }
    // No rethrow: the retry is scheduled through next_run_at with
    // exponential backoff; `failureCount` bounds retries without the queue
    // duplicating execution rows.
    logger.warn('Scheduled report run failed', { scheduleId, code, failureCount: schedule.failureCount, err })
  }
}
