"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { z } from 'zod'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { isValidCadence, isValidTimeZone } from '../../../../lib/schedule-cadence'
import { SNAPSHOT_RETENTION_DEFAULT_DAYS, SNAPSHOT_RETENTION_MAX_DAYS } from '../../../../data/validators'
import { CadencePicker, DEFAULT_CADENCE } from '../../schedules/components/CadencePicker'
import { ScheduleParamsEditor } from '../../schedules/components/ScheduleParamsEditor'
import { listTimeZones } from '../../schedules/components/cadence-text'

const snapshotFormSchema = z.object({
  reportId: z.string().uuid({ message: 'reports.snapshots.new.validation.report' }),
  name: z.string().trim().min(1).max(200),
  cadence: z.string().trim().refine(isValidCadence, { message: 'reports.schedules.new.validation.cadence' }),
  timezone: z.string().trim().min(1).max(80).refine(isValidTimeZone, { message: 'reports.schedules.new.validation.timezone' }),
  retentionDays: z.coerce.number().int().min(1).max(SNAPSHOT_RETENTION_MAX_DAYS),
  params: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
})
export type SnapshotFormValues = z.infer<typeof snapshotFormSchema>

/** A stored snapshot, as `GET /api/reports/snapshots` lists it. */
export type SnapshotRecord = {
  id: string
  reportId: string
  name: string
  cadence: string
  timezone: string
  retentionDays: number
  params?: Record<string, unknown>
  enabled: boolean
}

type ReportOption = { id: string; name: string; definition?: { type?: string } | null }

const SNAPSHOTTABLE_TYPES = new Set(['grouped', 'chart', 'summary'])

function detectDefaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export type SnapshotFormProps =
  | { mode: 'create'; initialReportId?: string }
  | { mode: 'edit'; snapshot: SnapshotRecord }

/**
 * Create or edit a report snapshot: report, capture cadence, timezone, history retention and the
 * report parameter values every capture uses. The report of an existing snapshot is fixed, since
 * its dataset columns come from that report.
 */
export function SnapshotForm(props: SnapshotFormProps) {
  const router = useRouter()
  const t = useT()
  const editing = props.mode === 'edit'
  const defaultTimezone = React.useMemo(() => detectDefaultTimezone(), [])
  const timeZones = React.useMemo(() => listTimeZones(defaultTimezone), [defaultTimezone])

  // Searched on the server (`q`): an organization can hold more reports than one page.
  const loadReportOptions = React.useCallback(async (query?: string) => {
    const search = query?.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''
    const call = await apiCall<{ items?: ReportOption[] }>(`/api/reports/reports?pageSize=100${search}`, undefined, { fallback: { items: [] } })
    if (!call.ok) return []
    const items = Array.isArray(call.result?.items) ? call.result!.items! : []
    return items
      .filter((report) => SNAPSHOTTABLE_TYPES.has(report.definition?.type ?? ''))
      .map((report) => ({ value: report.id, label: report.name }))
  }, [])
  const resolveReportLabel = React.useCallback(async (id: string) => {
    const call = await apiCall<{ items?: ReportOption[] }>(`/api/reports/reports?id=${encodeURIComponent(id)}&pageSize=1`, undefined, { fallback: { items: [] } })
    return (call.ok && call.result?.items?.[0]?.name) || t('reports.schedules.form.unknownReport', 'Report not available')
  }, [t])

  const fields = React.useMemo<CrudField[]>(() => [
    {
      id: 'reportId',
      label: t('reports.snapshots.new.fields.report', 'Report'),
      type: 'combobox',
      allowCustomValues: false,
      required: true,
      loadOptions: loadReportOptions,
      resolveLabel: resolveReportLabel,
      disabled: editing,
      description: editing
        ? t('reports.snapshots.form.reportFixed', 'The report of a snapshot cannot change: its history has that report\'s columns. Create a new snapshot for another report.')
        : t('reports.snapshots.new.fields.reportHint', 'A grouped, chart or summary report. Each capture stores its result rows as they are at that moment.'),
    },
    {
      id: 'name',
      label: t('reports.snapshots.new.fields.name', 'Name'),
      type: 'text',
      required: true,
      description: t('reports.snapshots.new.fields.nameHint', 'Also the name of the snapshot dataset you build trend reports on.'),
    },
    {
      id: 'cadence',
      label: t('reports.snapshots.new.fields.cadence', 'Capture'),
      type: 'custom',
      required: true,
      rendersOwnError: true,
      component: ({ id, value, values, error, disabled, setValue }) => (
        <CadencePicker
          id={id}
          value={typeof value === 'string' ? value : ''}
          timezone={typeof values?.timezone === 'string' ? values.timezone : ''}
          error={error}
          disabled={disabled}
          onChange={setValue}
        />
      ),
    },
    {
      id: 'timezone',
      label: t('reports.snapshots.new.fields.timezone', 'Timezone'),
      type: 'combobox',
      required: true,
      suggestions: timeZones,
      allowCustomValues: false,
    },
    {
      id: 'retentionDays',
      label: t('reports.snapshots.new.fields.retentionDays', 'Keep history (days)'),
      type: 'number',
      required: true,
      description: t('reports.snapshots.new.fields.retentionDaysHint', 'Captures older than this are deleted. Default: 730 days (2 years).'),
    },
    {
      id: 'params',
      label: t('reports.schedules.params.title', 'Report parameters'),
      type: 'custom',
      description: t('reports.snapshots.form.paramsHint', 'Values every capture uses. Required parameters must be filled.'),
      component: ({ id, value, values, disabled, setValue }) => (
        <ScheduleParamsEditor
          id={id}
          reportId={typeof values?.reportId === 'string' ? values.reportId : ''}
          value={value && typeof value === 'object' ? (value as Record<string, unknown>) : {}}
          disabled={disabled}
          onChange={setValue}
        />
      ),
    },
    ...(editing
      ? [{
          id: 'enabled',
          label: t('reports.schedules.form.enabled', 'Enabled'),
          type: 'checkbox',
          description: t('reports.snapshots.form.enabledHint', 'A disabled snapshot keeps its history but captures nothing.'),
        } satisfies CrudField]
      : []),
  ], [editing, loadReportOptions, resolveReportLabel, t, timeZones])

  const handleSubmit = React.useCallback(async (values: SnapshotFormValues) => {
    const common = {
      name: values.name,
      cadence: values.cadence,
      timezone: values.timezone,
      retentionDays: Number(values.retentionDays),
      params: values.params ?? {},
    }
    try {
      if (props.mode === 'edit') {
        await readApiResultOrThrow('/api/reports/snapshots', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: props.snapshot.id, ...common, enabled: values.enabled ?? props.snapshot.enabled }),
        })
        flash(t('reports.snapshots.form.saved', 'Snapshot saved.'), 'success')
      } else {
        const response = await readApiResultOrThrow<{ id: string; datasetId: string }>('/api/reports/snapshots', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reportId: values.reportId, ...common }),
        })
        if (!response?.id) throw createCrudFormError(t('reports.snapshots.new.error.create', 'Failed to create the snapshot.'))
        flash(t('reports.snapshots.new.success', 'Snapshot created.'), 'success')
      }
      router.push('/backend/reports/snapshots')
    } catch (err) {
      if (err && typeof err === 'object' && 'message' in err) throw err
      throw createCrudFormError(
        editing
          ? t('reports.snapshots.form.error.save', 'Failed to save the snapshot.')
          : t('reports.snapshots.new.error.create', 'Failed to create the snapshot.'),
      )
    }
  }, [editing, props, router, t])

  const initialValues = React.useMemo<Partial<SnapshotFormValues>>(() => (
    props.mode === 'edit'
      ? {
          reportId: props.snapshot.reportId,
          name: props.snapshot.name,
          cadence: props.snapshot.cadence,
          timezone: props.snapshot.timezone,
          retentionDays: props.snapshot.retentionDays,
          params: props.snapshot.params ?? {},
          enabled: props.snapshot.enabled,
        }
      : {
          reportId: props.initialReportId ?? '',
          cadence: DEFAULT_CADENCE,
          timezone: defaultTimezone,
          retentionDays: SNAPSHOT_RETENTION_DEFAULT_DAYS,
          params: {},
        }
  ), [defaultTimezone, props])

  return (
    <CrudForm<SnapshotFormValues>
      title={editing ? t('reports.snapshots.form.editTitle', 'Edit snapshot') : t('reports.snapshots.new.pageTitle', 'New Snapshot')}
      schema={snapshotFormSchema}
      fields={fields}
      initialValues={initialValues}
      submitLabel={editing ? t('reports.snapshots.form.save', 'Save snapshot') : t('reports.snapshots.new.actions.create', 'Create snapshot')}
      cancelHref="/backend/reports/snapshots"
      backHref="/backend/reports/snapshots"
      onSubmit={handleSubmit}
    />
  )
}

export default SnapshotForm
