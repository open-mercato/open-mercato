'use client'

import * as React from 'react'
import { z } from 'zod'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudField, type CrudFormGroup, type CrudCustomFieldRenderProps } from '@open-mercato/ui/backend/CrudForm'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import {
  ArchivePasswordFields,
  validateArchivePasswordInputs,
} from '../../../../components/ArchivePasswordFields'
import { DryRunCard, type DryRunRequest } from '../../../../components/DryRunCard'
import { DataExitLoadError } from '../../../../components/LoadError'
import type { DataExitOptions } from '../../../../components/types'

type FormValues = {
  profile: 'standard' | 'gdpr_return'
  scope: 'organization' | 'tenant'
  tenantId: string
  organizationId: string
  moduleSelection: 'all' | 'pick'
  moduleIds: string[]
  mode: 'encrypted' | 'plain'
  plainAcknowledged: boolean
  includeFiles: boolean
  archiveEncrypted: boolean
  archivePassword: string
  archivePasswordConfirm: string
  partSizeMb: number
  when: 'now' | 'schedule'
  scheduledFor: string
}

const MB = 1024 * 1024

function toRequest(values: Partial<FormValues>, options: DataExitOptions): DryRunRequest {
  return {
    ...(options.isSuperAdmin && values.tenantId ? { tenantId: values.tenantId } : {}),
    organizationId: values.scope === 'organization' ? values.organizationId || null : null,
    moduleIds: values.moduleSelection === 'pick' && values.moduleIds?.length ? values.moduleIds : null,
    includeFiles: values.includeFiles !== false,
    partSizeBytes: Math.round(Number(values.partSizeMb || options.partSize.defaultBytes / MB) * MB),
    ...(values.profile === 'gdpr_return' ? { profile: 'gdpr_return' as const } : {}),
  }
}

function segmented(items: Array<{ value: string; label: string }>, testId: string) {
  return function SegmentedField({ value, setValue, labelId, disabled }: CrudCustomFieldRenderProps) {
    return (
      <SegmentedControl
        value={typeof value === 'string' ? value : items[0]?.value}
        onValueChange={(next: string) => setValue(next)}
        aria-labelledby={labelId}
        disabled={disabled}
        data-testid={testId}
      >
        {items.map((item) => (
          <SegmentedControlItem key={item.value} value={item.value}>
            {item.label}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
    )
  }
}

export default function NewDataExitPage() {
  const t = useT()
  const [options, setOptions] = React.useState<DataExitOptions | null>(null)
  const [loadError, setLoadError] = React.useState(false)

  const load = React.useCallback(async () => {
    setLoadError(false)
    try {
      const call = await apiCall<DataExitOptions>('/api/data_exit/options', undefined, { fallback: null })
      if (call.ok && call.result) setOptions(call.result)
      else setLoadError(true)
    } catch {
      setLoadError(true)
    }
  }, [])

  React.useEffect(() => {
    void load()
  }, [load])

  return (
    <Page>
      <PageBody>
        {loadError ? (
          <DataExitLoadError label={t('data_exit.form.loadError', 'Could not load data exit options.')} onRetry={() => void load()} />
        ) : options ? (
          <NewDataExitForm initialOptions={options} />
        ) : (
          <LoadingMessage label={t('data_exit.form.loading', 'Loading…')} />
        )}
      </PageBody>
    </Page>
  )
}

function NewDataExitForm({ initialOptions }: { initialOptions: DataExitOptions }) {
  const t = useT()
  const [tenantId, setTenantId] = React.useState(initialOptions.tenantId)
  const [targetOptions, setTargetOptions] = React.useState<DataExitOptions | null>(null)
  const [failedTenant, setFailedTenant] = React.useState<string | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const matchedOptions = tenantId === initialOptions.tenantId
    ? initialOptions
    : targetOptions?.tenantId === tenantId ? targetOptions : null
  const options = matchedOptions ?? initialOptions
  const loadFailed = failedTenant === tenantId
  const loadLabel = t('data_exit.form.loadError', 'Could not load data exit options.')

  React.useEffect(() => {
    if (tenantId === initialOptions.tenantId) return
    let current = true
    const load = async () => {
      try {
        const call = await apiCall<DataExitOptions>(`/api/data_exit/options?tenantId=${encodeURIComponent(tenantId)}`, undefined, { fallback: null })
        if (!current) return
        if (call.ok && call.result?.tenantId === tenantId) setTargetOptions(call.result)
        else setFailedTenant(tenantId)
      } catch {
        if (current) setFailedTenant(tenantId)
      }
    }
    void load()
    return () => { current = false }
  }, [tenantId, initialOptions.tenantId, attempt])

  const schema = React.useMemo(() => {
    const minMb = options.partSize.minBytes / MB
    const maxMb = options.partSize.maxBytes / MB
    return z
      .object({
        profile: z.enum(['standard', 'gdpr_return']).default('standard'),
        scope: z.enum(['organization', 'tenant']),
        tenantId: z.string().optional(),
        organizationId: z.string().optional(),
        moduleSelection: z.enum(['all', 'pick']),
        moduleIds: z.array(z.string()).optional(),
        mode: z.enum(['encrypted', 'plain']),
        plainAcknowledged: z.boolean().optional(),
        includeFiles: z.boolean().optional(),
        archiveEncrypted: z.boolean().optional(),
        archivePassword: z.string().optional(),
        archivePasswordConfirm: z.string().optional(),
        partSizeMb: z.coerce
          .number()
          .min(minMb, t('data_exit.form.errors.partSizeRange', 'Choose between {min} MB and {max} MB.', { min: minMb, max: maxMb }))
          .max(maxMb, t('data_exit.form.errors.partSizeRange', 'Choose between {min} MB and {max} MB.', { min: minMb, max: maxMb })),
        when: z.enum(['now', 'schedule']),
        scheduledFor: z.string().optional(),
      })
      .superRefine((values, ctx) => {
        if (!matchedOptions || (options.isSuperAdmin && values.tenantId !== matchedOptions.tenantId)) {
          ctx.addIssue({ code: 'custom', path: ['tenantId'], message: loadFailed ? loadLabel : t('data_exit.form.loading', 'Loading…') })
        } else if (values.scope === 'organization' && !matchedOptions.organizations.some((organization) => organization.id === values.organizationId)) {
          ctx.addIssue({ code: 'custom', path: ['organizationId'], message: t('data_exit.form.errors.organizationRequired', 'Select an organization.') })
        }
        if (values.moduleSelection === 'pick' && !values.moduleIds?.length) {
          ctx.addIssue({ code: 'custom', path: ['moduleIds'], message: t('data_exit.form.errors.modulesRequired', 'Select at least one module.') })
        }
        if ((values.mode === 'plain' || values.profile === 'gdpr_return') && !values.plainAcknowledged) {
          ctx.addIssue({
            code: 'custom',
            path: ['plainAcknowledged'],
            message: t('data_exit.form.errors.plainAcknowledgement', 'Confirm that you take custody of decrypted personal data.'),
          })
        }
        if (values.when === 'schedule' && (!values.scheduledFor || new Date(values.scheduledFor).getTime() <= Date.now())) {
          ctx.addIssue({ code: 'custom', path: ['scheduledFor'], message: t('data_exit.form.errors.scheduleFuture', 'Pick a time in the future.') })
        }
        const effectiveArchiveEncrypted = values.mode === 'plain' || values.profile === 'gdpr_return' || values.archiveEncrypted === true
        const passwordValidation = validateArchivePasswordInputs({
          enabled: effectiveArchiveEncrypted,
          password: values.archivePassword ?? '',
          confirmPassword: values.archivePasswordConfirm ?? '',
          t,
        })
        if (passwordValidation.passwordError) {
          ctx.addIssue({ code: 'custom', path: ['archiveEncrypted'], message: passwordValidation.passwordError })
        } else if (passwordValidation.confirmError) {
          ctx.addIssue({ code: 'custom', path: ['archiveEncrypted'], message: passwordValidation.confirmError })
        }
      })
  }, [options, matchedOptions, loadFailed, loadLabel, t])

  const fields = React.useMemo<CrudField[]>(() => {
    const profileItems = [
      { value: 'standard', label: t('data_exit.profile.standard', 'Standard export') },
      ...(options.capabilities.exportPlain ? [{ value: 'gdpr_return', label: t('data_exit.profile.gdpr_return', 'GDPR tenant return') }] : []),
    ]
    const scopeItems = [
      ...(options.capabilities.exportOrganization ? [{ value: 'organization', label: t('data_exit.scope.organization', 'One organization') }] : []),
      ...(options.capabilities.exportTenant ? [{ value: 'tenant', label: t('data_exit.scope.tenant', 'Whole tenant') }] : []),
    ]
    const list: CrudField[] = [
      {
        id: 'profile',
        label: t('data_exit.form.profile', 'Export profile'),
        type: 'custom',
        description: t(
          'data_exit.form.profileHelp',
          'Standard exports all mapped tables. GDPR tenant return exports decrypted allowlist projections and owner-enumerated external files, reporting missing projections or sources as incomplete.',
        ),
        component: ({ value, setValue, setFormValue, labelId, disabled }) => (
          <SegmentedControl
            value={typeof value === 'string' ? value : 'standard'}
            onValueChange={(next: string) => {
              setValue(next)
              if (next === 'gdpr_return') {
                setFormValue?.('mode', 'plain')
                setFormValue?.('moduleSelection', 'all')
                setFormValue?.('includeFiles', true)
              }
            }}
            aria-labelledby={labelId}
            disabled={disabled}
            data-testid="data-exit-profile"
          >
            {profileItems.map((item) => (
              <SegmentedControlItem key={item.value} value={item.value}>
                {item.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        ),
      },
      { id: 'scope', label: t('data_exit.form.scope', 'Scope'), type: 'custom', component: segmented(scopeItems, 'data-exit-scope') },
    ]
    if (options.isSuperAdmin) {
      list.push({
        id: 'tenantId',
        label: t('data_exit.form.tenant', 'Tenant'),
        type: 'custom',
        component: ({ value, setValue, setFormValue, labelId, disabled }) => (
          <Select
            value={typeof value === 'string' ? value : undefined}
            disabled={disabled}
            onValueChange={(nextTenant) => {
              setValue(nextTenant)
              setFormValue?.('organizationId', '')
              setTargetOptions(null)
              setFailedTenant(null)
              setTenantId(nextTenant)
            }}
          >
            <SelectTrigger aria-labelledby={labelId}><SelectValue /></SelectTrigger>
            <SelectContent>
              {initialOptions.tenants.map((tenant) => <SelectItem key={tenant.id} value={tenant.id}>{tenant.name}</SelectItem>)}
            </SelectContent>
          </Select>
        ),
      })
    }
    list.push(
      {
        id: 'organizationId',
        label: t('data_exit.form.organization', 'Organization'),
        type: 'select',
        options: matchedOptions?.organizations.map((organization) => ({ value: organization.id, label: organization.name })) ?? [],
        disabled: !matchedOptions,
        visibleWhen: { field: 'scope', equals: 'organization' },
      },
      {
        id: 'moduleSelection',
        label: t('data_exit.form.modules', 'Modules'),
        type: 'custom',
        component: segmented(
          [
            { value: 'all', label: t('data_exit.form.modulesAll', 'All modules') },
            { value: 'pick', label: t('data_exit.form.modulesPick', 'Pick modules') },
          ],
          'data-exit-modules',
        ),
      },
      {
        id: 'moduleIds',
        label: t('data_exit.form.moduleIds', 'Modules to export'),
        type: 'select',
        multiple: true,
        listbox: true,
        options: options.modules.map((moduleId) => ({ value: moduleId, label: moduleId })),
        visibleWhen: { field: 'moduleSelection', equals: 'pick' },
      },
      {
        id: 'mode',
        label: t('data_exit.form.mode', 'Field-level encrypted data'),
        type: 'custom',
        component: ({ value, setValue, values, labelId, disabled }) => {
          const isGdprReturn = values?.profile === 'gdpr_return'
          const modeItems = isGdprReturn
            ? [{ value: 'plain', label: t('data_exit.form.modePlain', 'Decrypt (plain)') }]
            : [
                { value: 'encrypted', label: t('data_exit.form.modeEncrypted', 'Keep encrypted') },
                ...(options.capabilities.exportPlain ? [{ value: 'plain', label: t('data_exit.form.modePlain', 'Decrypt (plain)') }] : []),
              ]
          return (
            <SegmentedControl
              value={isGdprReturn ? 'plain' : typeof value === 'string' ? value : modeItems[0]?.value}
              onValueChange={(next: string) => setValue(next)}
              aria-labelledby={labelId}
              disabled={disabled || isGdprReturn}
              data-testid="data-exit-mode"
            >
              {modeItems.map((item) => (
                <SegmentedControlItem key={item.value} value={item.value}>
                  {item.label}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          )
        },
        description: t(
          'data_exit.form.modeHelp',
          'Keep encrypted exports ciphertext exactly as stored, with the encryption maps. Decrypt writes readable personal data.',
        ),
      },
      {
        id: 'plainAcknowledged',
        label: t('data_exit.form.plainAcknowledged', 'I take custody of the decrypted personal data in these archives'),
        type: 'checkbox',
        visibleWhen: { field: 'mode', equals: 'plain' },
        description: (
          <Alert status="error" size="sm" className="mt-2">
            <AlertTitle>{t('data_exit.form.plainWarningTitle', 'Archives will contain readable personal data')}</AlertTitle>
            <AlertDescription>
              {t(
                'data_exit.form.plainWarning',
                'Anyone who downloads these parts holds plaintext personal data. Plain archives are deleted after {hours} hours.',
                { hours: options.retention.plainHours },
              )}
            </AlertDescription>
          </Alert>
        ),
      },
      { id: 'includeFiles', label: t('data_exit.form.includeFiles', 'Include stored files'), type: 'checkbox' },
      {
        id: 'archiveEncrypted',
        label: t('data_exit.archivePassword.sectionLabel', 'Archive password protection'),
        type: 'custom',
        component: ({ value, setValue, setFormValue, values, disabled }) => {
          const requiredForPlain = values?.mode === 'plain' || values?.profile === 'gdpr_return'
          const enabled = requiredForPlain || value === true
          const password = typeof values?.archivePassword === 'string' ? values.archivePassword : ''
          const confirmPassword = typeof values?.archivePasswordConfirm === 'string' ? values.archivePasswordConfirm : ''
          const validation = enabled
            ? validateArchivePasswordInputs({ enabled, password, confirmPassword, t })
            : { passwordError: null, confirmError: null }
          return (
            <ArchivePasswordFields
              enabled={enabled}
              password={password}
              confirmPassword={confirmPassword}
              passwordError={password || confirmPassword ? validation.passwordError : null}
              confirmError={confirmPassword ? validation.confirmError : null}
              disabled={disabled}
              required={requiredForPlain}
              onEnabledChange={(next) => {
                if (requiredForPlain && !next) return
                setValue(next)
              }}
              onPasswordChange={(next) => setFormValue?.('archivePassword', next)}
              onConfirmPasswordChange={(next) => setFormValue?.('archivePasswordConfirm', next)}
            />
          )
        },
      },
      {
        id: 'partSizeMb',
        label: t('data_exit.form.partSize', 'Maximum archive size (MB)'),
        type: 'number',
        description: t('data_exit.form.partSizeHelp', 'Each ZIP part stays below this size. A single larger file gets its own part.'),
      },
      {
        id: 'when',
        label: t('data_exit.form.when', 'When'),
        type: 'custom',
        component: segmented(
          [
            { value: 'now', label: t('data_exit.form.whenNow', 'Queue now') },
            { value: 'schedule', label: t('data_exit.form.whenSchedule', 'Schedule') },
          ],
          'data-exit-when',
        ),
      },
      {
        id: 'scheduledFor',
        label: t('data_exit.form.scheduledFor', 'Start at'),
        type: 'datetime-local',
        visibleWhen: { field: 'when', equals: 'schedule' },
        description: options.schedulerAvailable
          ? undefined
          : t('data_exit.list.schedulerUnavailable', 'The scheduler module is unavailable. Scheduled data exits start the next time this page is opened after their time.'),
      },
    )
    return list
  }, [options, matchedOptions, initialOptions.tenants, t])

  const groups = React.useMemo<CrudFormGroup[]>(() => {
    return [
      {
        id: 'scope',
        title: t('data_exit.form.groups.scope', 'What to export'),
        column: 1,
        fields: ['profile', ...(options.isSuperAdmin ? ['tenantId'] : []), 'scope', 'organizationId', 'moduleSelection', 'moduleIds'],
      },
      { id: 'contents', title: t('data_exit.form.groups.contents', 'Contents'), column: 1, fields: ['mode', 'plainAcknowledged', 'includeFiles'] },
      { id: 'archive', title: t('data_exit.form.groups.archive', 'Archive and timing'), column: 1, fields: ['archiveEncrypted', 'partSizeMb', 'when', 'scheduledFor'] },
      {
        id: 'dryRun',
        title: t('data_exit.form.groups.dryRun', 'Dry run'),
        column: 1,
        component: ({ values }) => {
          const current = values as Partial<FormValues>
          const ready = Boolean(matchedOptions && (
            current.scope === 'tenant' || matchedOptions.organizations.some((organization) => organization.id === current.organizationId)
          ))
          return <DryRunCard key={tenantId} request={toRequest(current, options)} ready={ready} />
        },
      },
    ]
  }, [options, matchedOptions, tenantId, t])

  const initialValues: Partial<FormValues> = {
    profile: 'standard',
    scope: initialOptions.capabilities.exportOrganization ? 'organization' : 'tenant',
    tenantId: initialOptions.tenantId,
    organizationId: initialOptions.organizations.length === 1 ? initialOptions.organizations[0].id : '',
    moduleSelection: 'all',
    moduleIds: [],
    mode: 'encrypted',
    plainAcknowledged: false,
    includeFiles: true,
    archiveEncrypted: false,
    archivePassword: '',
    archivePasswordConfirm: '',
    partSizeMb: initialOptions.partSize.defaultBytes / MB,
    when: 'now',
    scheduledFor: '',
  }

  return (
    <>
      {loadFailed ? (
        <DataExitLoadError
          label={loadLabel}
          onRetry={() => {
            setFailedTenant(null)
            setAttempt((previous) => previous + 1)
          }}
        />
      ) : !matchedOptions ? (
        <LoadingMessage label={t('data_exit.form.loading', 'Loading…')} />
      ) : null}
      <CrudForm<FormValues>
        title={t('data_exit.form.title', 'New data exit')}
        titleHeadingLevel={1}
        backHref="/backend/config/data-exit"
        cancelHref="/backend/config/data-exit"
        schema={schema as unknown as z.ZodType<FormValues>}
        fields={fields}
        groups={groups}
        initialValues={initialValues}
        submitLabel={t('data_exit.form.submit', 'Start data exit')}
        onSubmit={async (values) => {
          const request = toRequest(values, options)
          const call = await createCrud<{ runId: string }>(
            'data_exit/runs',
            {
              ...request,
              mode: values.profile === 'gdpr_return' ? 'plain' : values.mode,
              ...((values.profile === 'gdpr_return' || values.mode === 'plain' || values.archiveEncrypted) && values.archivePassword
                ? { archivePassword: values.archivePassword }
                : {}),
              scheduledFor: values.when === 'schedule' && values.scheduledFor ? new Date(values.scheduledFor).toISOString() : null,
            },
            { errorMessage: t('data_exit.form.submitFailed', 'Could not start the data exit.') },
          )
          return { resourceId: call.result?.runId }
        }}
        successRedirect={(_values, result) => (result && result.resourceId ? `/backend/config/data-exit/${result.resourceId}` : '/backend/config/data-exit')}
      />
    </>
  )
}
