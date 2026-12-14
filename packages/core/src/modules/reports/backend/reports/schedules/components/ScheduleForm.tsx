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
import { alertConditionSchema, SCHEDULE_FORMATS, type AlertCondition, type ScheduleRecipient } from '../../../../data/validators'
import { AlertConditionEditor } from './AlertConditionEditor'
import { CadencePicker, DEFAULT_CADENCE } from './CadencePicker'
import { FormatsMultiSelect } from './FormatsMultiSelect'
import { ScheduleParamsEditor } from './ScheduleParamsEditor'
import { isScheduleFormat, listTimeZones } from './cadence-text'
import { useReportsFeatures } from '../../../../widgets/useReportsFeatures'

const scheduleFormSchema = z.object({
  reportId: z.string().uuid({ message: 'reports.schedules.new.validation.report' }),
  name: z.string().trim().min(1).max(200),
  cadence: z.string().trim().refine(isValidCadence, { message: 'reports.schedules.new.validation.cadence' }),
  timezone: z.string().trim().min(1).max(80).refine(isValidTimeZone, { message: 'reports.schedules.new.validation.timezone' }),
  recipientsEmails: z.string().trim().max(2000).optional(),
  recipientUserIds: z.array(z.string()).optional(),
  recipientRoleIds: z.array(z.string()).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  formats: z.array(z.enum(SCHEDULE_FORMATS)).min(1, { message: 'reports.schedules.new.error.noFormats' }),
  exportDetails: z.boolean().optional(),
  enabled: z.boolean().optional(),
  runAsOwner: z.boolean().optional(),
  condition: alertConditionSchema.nullable().optional(),
})
export type ScheduleFormValues = z.infer<typeof scheduleFormSchema>

/** A stored schedule, as `GET /api/reports/schedules` lists it. */
export type ScheduleRecord = {
  id: string
  reportId: string
  name: string
  cadence: string
  timezone: string
  recipients: ScheduleRecipient[]
  params?: Record<string, unknown>
  formats?: string[]
  exportDetails?: boolean
  runAs?: 'owner' | 'recipient'
  condition?: AlertCondition | null
  enabled: boolean
}

type ReportOption = { id: string; name: string }
type Principals = { users?: Array<{ id: string; label: string; email: string | null }>; roles?: Array<{ id: string; name: string }> }

function parseEmails(raw: string | undefined): Array<{ type: 'email'; email: string }> {
  const out: Array<{ type: 'email'; email: string }> = []
  const seen = new Set<string>()
  for (const piece of (raw ?? '').split(/[,;\s]+/)) {
    const value = piece.trim()
    // Loose validation: zod's `.email()` runs on the API.
    if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || seen.has(value.toLowerCase())) continue
    seen.add(value.toLowerCase())
    out.push({ type: 'email', email: value })
  }
  return out
}

function detectDefaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** Form values of a stored schedule. */
export function scheduleToFormValues(schedule: ScheduleRecord): Partial<ScheduleFormValues> {
  const recipients = Array.isArray(schedule.recipients) ? schedule.recipients : []
  return {
    reportId: schedule.reportId,
    name: schedule.name,
    cadence: schedule.cadence,
    timezone: schedule.timezone,
    recipientsEmails: recipients.flatMap((r) => (r.type === 'email' ? [r.email] : [])).join('\n'),
    recipientUserIds: recipients.flatMap((r) => (r.type === 'user' ? [r.userId] : [])),
    recipientRoleIds: recipients.flatMap((r) => (r.type === 'role' ? [r.roleId] : [])),
    params: schedule.params ?? {},
    formats: (schedule.formats ?? ['csv']).filter(isScheduleFormat),
    exportDetails: schedule.exportDetails === true,
    enabled: schedule.enabled,
    runAsOwner: schedule.runAs === 'owner',
    condition: schedule.condition ?? null,
  }
}

export type ScheduleFormProps =
  | { mode: 'create'; initialReportId?: string }
  | { mode: 'edit'; schedule: ScheduleRecord }

/**
 * Create or edit a report schedule: report, cadence, recipients (users, roles and e-mail
 * addresses), report parameters, formats, alert condition and, for administrators, "Send as owner".
 */
export function ScheduleForm(props: ScheduleFormProps) {
  const router = useRouter()
  const t = useT()
  const { isAdmin } = useReportsFeatures()
  const defaultTimezone = React.useMemo(() => detectDefaultTimezone(), [])
  const timeZones = React.useMemo(() => listTimeZones(defaultTimezone), [defaultTimezone])
  const editing = props.mode === 'edit'

  // Searched on the server (`q`): an organization can hold more reports than one page.
  const loadReportOptions = React.useCallback(async (query?: string) => {
    const search = query?.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''
    const call = await apiCall<{ items?: ReportOption[] }>(`/api/reports/reports?pageSize=100${search}`, undefined, { fallback: { items: [] } })
    if (!call.ok) return []
    const items = Array.isArray(call.result?.items) ? call.result!.items! : []
    return items.map((r) => ({ value: r.id, label: r.name }))
  }, [])
  const resolveReportLabel = React.useCallback(async (id: string) => {
    const call = await apiCall<{ items?: ReportOption[] }>(`/api/reports/reports?id=${encodeURIComponent(id)}&pageSize=1`, undefined, { fallback: { items: [] } })
    return (call.ok && call.result?.items?.[0]?.name) || t('reports.schedules.form.unknownReport', 'Report not available')
  }, [t])

  const principalsRef = React.useRef<Promise<Principals> | null>(null)
  const loadPrincipals = React.useCallback(() => {
    principalsRef.current ??= apiCall<Principals>('/api/reports/share-principals', undefined, { fallback: { users: [], roles: [] } })
      .then((call) => (call.ok && call.result ? call.result : { users: [], roles: [] }))
    return principalsRef.current
  }, [])
  const loadUserOptions = React.useCallback(async () => {
    const principals = await loadPrincipals()
    return (principals.users ?? []).map((user) => ({ value: user.id, label: user.email && user.email !== user.label ? `${user.label} (${user.email})` : user.label }))
  }, [loadPrincipals])
  const loadRoleOptions = React.useCallback(async () => {
    const principals = await loadPrincipals()
    return (principals.roles ?? []).map((role) => ({ value: role.id, label: role.name }))
  }, [loadPrincipals])

  const fields = React.useMemo<CrudField[]>(() => [
    {
      id: 'reportId',
      label: t('reports.schedules.new.fields.report', 'Report'),
      type: 'combobox',
      allowCustomValues: false,
      required: true,
      loadOptions: loadReportOptions,
      resolveLabel: resolveReportLabel,
      disabled: editing,
      ...(editing ? { description: t('reports.schedules.form.reportFixed', 'The report of a schedule cannot change. Create a new schedule for another report.') } : {}),
    },
    {
      id: 'name',
      label: t('reports.schedules.new.fields.name', 'Name'),
      type: 'text',
      required: true,
      description: t('reports.schedules.new.fields.nameHint', 'Visible in the schedules list and email subject.'),
    },
    {
      id: 'cadence',
      label: t('reports.schedules.new.fields.cadence', 'Cadence'),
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
      label: t('reports.schedules.new.fields.timezone', 'Timezone'),
      type: 'combobox',
      required: true,
      placeholder: 'Europe/Warsaw',
      suggestions: timeZones,
      allowCustomValues: false,
      description: t('reports.schedules.new.fields.timezoneHint', 'IANA timezone name. Defaults to the browser timezone.'),
    },
    {
      id: 'recipientUserIds',
      label: t('reports.schedules.form.recipientUsers', 'Recipient users'),
      type: 'select',
      multiple: true,
      listbox: true,
      loadOptions: loadUserOptions,
      description: t('reports.schedules.form.recipientUsersHint', 'Each user gets the report with their own access, unless it is sent as owner.'),
    },
    {
      id: 'recipientRoleIds',
      label: t('reports.schedules.form.recipientRoles', 'Recipient roles'),
      type: 'select',
      multiple: true,
      listbox: true,
      loadOptions: loadRoleOptions,
      description: t('reports.schedules.form.recipientRolesHint', 'Every user holding the role at send time gets the report. One delivery reaches at most 200 people.'),
    },
    {
      id: 'recipientsEmails',
      label: t('reports.schedules.new.fields.recipients', 'Recipient emails'),
      type: 'textarea',
      description: t('reports.schedules.form.recipientsEmailsHint', 'Comma- or newline-separated email addresses. External addresses need "Send as owner".'),
    },
    {
      id: 'params',
      label: t('reports.schedules.params.title', 'Report parameters'),
      type: 'custom',
      description: t('reports.schedules.params.hint', 'Values used on every run. Required parameters must be filled.'),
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
    {
      id: 'formats',
      label: t('reports.schedules.new.fields.formats', 'Formats'),
      type: 'custom',
      required: true,
      description: t('reports.schedules.new.fields.formatsHint', 'Each selected format is attached to the delivery email.'),
      component: ({ id, value, disabled, setValue }) => (
        <FormatsMultiSelect
          id={id}
          value={Array.isArray(value) ? value.filter(isScheduleFormat) : []}
          disabled={disabled}
          onChange={setValue}
        />
      ),
    },
    {
      id: 'exportDetails',
      label: t('reports.schedules.form.exportDetails', 'With details'),
      type: 'checkbox',
      description: t('reports.schedules.form.exportDetailsHint', 'Grouped reports with Details fields: the files list the records of each group under it.'),
    },
    {
      id: 'condition',
      label: t('reports.schedules.alert.title', 'Alert condition'),
      type: 'custom',
      rendersOwnError: true,
      description: t(
        'reports.schedules.alert.hint',
        'Optional. When set, the schedule sends only when the condition holds for the recipient\'s own result; otherwise the run is recorded as skipped.',
      ),
      component: ({ id, value, values, error, disabled, setValue }) => (
        <AlertConditionEditor
          id={id}
          reportId={typeof values?.reportId === 'string' ? values.reportId : ''}
          value={value && typeof value === 'object' ? (value as AlertCondition) : null}
          error={error}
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
          description: t('reports.schedules.form.enabledHint', 'Enabling a schedule disabled after failures resets its failure count.'),
        } satisfies CrudField]
      : []),
    ...(isAdmin
      ? [{
          id: 'runAsOwner',
          label: t('reports.schedules.new.fields.runAsOwner', 'Send as owner'),
          type: 'checkbox',
          description: t(
            'reports.schedules.new.fields.runAsOwnerHint',
            'Run once with your access and send the same result to every recipient. Required for external email addresses. Otherwise each recipient gets the report with their own access.',
          ),
        } satisfies CrudField]
      : []),
  ], [editing, isAdmin, loadReportOptions, loadRoleOptions, loadUserOptions, resolveReportLabel, t, timeZones])

  const handleSubmit = React.useCallback(async (values: ScheduleFormValues) => {
    const recipients: ScheduleRecipient[] = [
      ...(values.recipientUserIds ?? []).map((userId) => ({ type: 'user' as const, userId })),
      ...(values.recipientRoleIds ?? []).map((roleId) => ({ type: 'role' as const, roleId })),
      ...parseEmails(values.recipientsEmails),
    ]
    if (recipients.length === 0) {
      throw createCrudFormError(t('reports.schedules.form.error.noRecipients', 'Add at least one recipient: a user, a role or an email address.'))
    }
    const formats = SCHEDULE_FORMATS.filter((format) => values.formats.includes(format))
    if (formats.length === 0) {
      throw createCrudFormError(t('reports.schedules.new.error.noFormats', 'Pick at least one format.'))
    }
    const common = {
      name: values.name,
      cadence: values.cadence,
      timezone: values.timezone,
      recipients,
      params: values.params ?? {},
      formats,
      exportDetails: values.exportDetails === true,
      ...(isAdmin ? { runAs: values.runAsOwner ? 'owner' : 'recipient' } : {}),
    }
    try {
      if (props.mode === 'edit') {
        await readApiResultOrThrow('/api/reports/schedules', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: props.schedule.id, ...common, enabled: values.enabled ?? props.schedule.enabled, condition: values.condition ?? null }),
        })
        flash(t('reports.schedules.form.saved', 'Schedule saved.'), 'success')
      } else {
        const response = await readApiResultOrThrow<{ id: string }>('/api/reports/schedules', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            reportId: values.reportId,
            ...common,
            ...(isAdmin ? {} : { runAs: 'recipient' }),
            enabled: values.enabled ?? true,
            ...(values.condition ? { condition: values.condition } : {}),
          }),
        })
        if (!response?.id) throw createCrudFormError(t('reports.schedules.new.error.create', 'Failed to create schedule.'))
        flash(t('reports.schedules.new.success', 'Schedule created.'), 'success')
      }
      router.push('/backend/reports/schedules')
    } catch (err) {
      if (err && typeof err === 'object' && 'message' in err) throw err
      throw createCrudFormError(
        editing
          ? t('reports.schedules.form.error.save', 'Failed to save schedule.')
          : t('reports.schedules.new.error.create', 'Failed to create schedule.'),
      )
    }
  }, [editing, isAdmin, props, router, t])

  const initialValues = React.useMemo<Partial<ScheduleFormValues>>(() => (
    props.mode === 'edit'
      ? scheduleToFormValues(props.schedule)
      : {
          reportId: props.initialReportId ?? '',
          cadence: DEFAULT_CADENCE,
          timezone: defaultTimezone,
          recipientsEmails: '',
          recipientUserIds: [],
          recipientRoleIds: [],
          params: {},
          formats: ['csv'],
          exportDetails: false,
          enabled: true,
          runAsOwner: false,
          condition: null,
        }
  ), [defaultTimezone, props])

  return (
    <CrudForm<ScheduleFormValues>
      title={editing ? t('reports.schedules.form.editTitle', 'Edit schedule') : t('reports.schedules.new.pageTitle', 'New Schedule')}
      schema={scheduleFormSchema}
      fields={fields}
      initialValues={initialValues}
      submitLabel={editing ? t('reports.schedules.form.save', 'Save schedule') : t('reports.schedules.new.actions.create', 'Create schedule')}
      cancelHref="/backend/reports/schedules"
      backHref="/backend/reports/schedules"
      onSubmit={handleSubmit}
    />
  )
}

export default ScheduleForm
