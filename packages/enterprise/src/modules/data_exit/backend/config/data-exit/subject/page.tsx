'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Search, ShieldCheck } from 'lucide-react'
import { useOptionalLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@open-mercato/ui/primitives/table'
import { DataExitLoadError } from '../../../../components/LoadError'
import {
  ArchivePasswordFields,
  validateArchivePasswordInputs,
} from '../../../../components/ArchivePasswordFields'
import { formatNumber } from '../../../../components/format'
import type {
  DataExitOptions,
  ResolvedSubjectCandidate,
  SubjectEstimateResponse,
  SubjectIdentifierKindItem,
  SubjectResolveResponse,
} from '../../../../components/types'

const ALL_ORGANIZATIONS_VALUE = '__all__'
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_PATTERN = /^[+\d][\d\s().-]{5,}$/

function subjectKey(subject: { kind: string; id: string }): string {
  return `${subject.kind}::${subject.id}`
}

function getValuePlaceholder(kind: string, t: ReturnType<typeof useT>): string {
  if (kind === 'email') return t('data_exit.subject.placeholders.email', 'anna@example.com')
  if (kind === 'phone') return t('data_exit.subject.placeholders.phone', '+48500123456')
  if (kind === 'national_id') return t('data_exit.subject.placeholders.national_id', '90010112345')
  if (kind === 'tax_id') return t('data_exit.subject.placeholders.tax_id', 'PL1234567890')
  return t('data_exit.subject.placeholders.default', 'Enter identifier value')
}

function validateIdentifierInput(
  kind: string,
  normalize: string | undefined,
  rawValue: string,
  t: ReturnType<typeof useT>,
): string | null {
  const trimmed = rawValue.trim()
  if (!trimmed) {
    return t('data_exit.subject.errors.valueRequired', 'Enter an identifier value.')
  }
  if (normalize === 'email' || kind === 'email') {
    if (!EMAIL_PATTERN.test(trimmed)) {
      return t('data_exit.subject.errors.invalidEmail', 'Enter a valid email address.')
    }
  } else if (normalize === 'phone_e164' || kind === 'phone') {
    const digits = trimmed.replace(/\D/g, '')
    if (!PHONE_PATTERN.test(trimmed) || digits.length < 6) {
      return t('data_exit.subject.errors.invalidPhone', 'Enter a valid phone number (for example +48500123456).')
    }
  }
  return null
}

function resolveApiErrorMessage(
  result: unknown,
  fallback: string,
  t: ReturnType<typeof useT>,
): string {
  if (result && typeof result === 'object') {
    const record = result as { code?: unknown; error?: unknown }
    if (typeof record.code === 'string' && record.code.trim()) {
      const translated = t(`data_exit.errors.${record.code.trim()}`, '')
      if (translated) return translated
    }
    if (typeof record.error === 'string' && record.error.trim()) {
      const translated = t(`data_exit.errors.${record.error.trim()}`, '')
      return translated || record.error.trim()
    }
  }
  return fallback
}

export default function GdprSubjectExportPage() {
  const t = useT()
  const [options, setOptions] = React.useState<DataExitOptions | null>(null)
  const [identifierKinds, setIdentifierKinds] = React.useState<SubjectIdentifierKindItem[] | null>(null)
  const [loadError, setLoadError] = React.useState(false)

  const load = React.useCallback(async () => {
    setLoadError(false)
    try {
      const [optionsCall, kindsCall] = await Promise.all([
        apiCall<DataExitOptions>('/api/data_exit/options', undefined, { fallback: null }),
        apiCall<{ items?: SubjectIdentifierKindItem[] }>('/api/data_exit/subjects/identifier-kinds', undefined, {
          fallback: null,
        }),
      ])
      if (optionsCall.ok && optionsCall.result && kindsCall.ok && Array.isArray(kindsCall.result?.items)) {
        setOptions(optionsCall.result)
        setIdentifierKinds(kindsCall.result.items)
      } else {
        setLoadError(true)
      }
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
          <DataExitLoadError
            label={t('data_exit.subject.loadError', 'Could not load GDPR subject export options.')}
            onRetry={() => void load()}
          />
        ) : options && identifierKinds ? (
          <GdprSubjectExportWorkbench initialOptions={options} identifierKinds={identifierKinds} />
        ) : (
          <LoadingMessage label={t('data_exit.form.loading', 'Loading…')} />
        )}
      </PageBody>
    </Page>
  )
}

function formatExportPeopleLabel(
  count: number,
  locale: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  if (count === 1) {
    return t('data_exit.subject.exportOne', 'Export 1 person')
  }
  const formattedCount = formatNumber(count)
  let category: Intl.LDMLPluralRule = 'other'
  try {
    category = new Intl.PluralRules(locale ?? 'en').select(count)
  } catch {
    category = 'other'
  }
  if (category === 'few') {
    return t('data_exit.subject.exportFew', 'Export {count} people', { count: formattedCount })
  }
  return t('data_exit.subject.exportMany', 'Export {count} people', { count: formattedCount })
}

function GdprSubjectExportWorkbench({
  initialOptions,
  identifierKinds,
}: {
  initialOptions: DataExitOptions
  identifierKinds: SubjectIdentifierKindItem[]
}) {
  const t = useT()
  const locale = useOptionalLocale()
  const router = useRouter()
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'data-exit-subject-export' })

  const [tenantId, setTenantId] = React.useState(initialOptions.tenantId)
  const [targetOptions, setTargetOptions] = React.useState<DataExitOptions | null>(null)
  const [tenantLoadError, setTenantLoadError] = React.useState(false)
  const activeOptions =
    tenantId === initialOptions.tenantId
      ? initialOptions
      : targetOptions?.tenantId === tenantId
        ? targetOptions
        : initialOptions

  const defaultKind = React.useMemo(() => {
    if (identifierKinds.some((item) => item.kind === 'email')) return 'email'
    return identifierKinds[0]?.kind ?? 'email'
  }, [identifierKinds])

  const [identifierKind, setIdentifierKind] = React.useState(defaultKind)
  const [identifierValue, setIdentifierValue] = React.useState('')
  const [organizationValue, setOrganizationValue] = React.useState<string>(() => {
    if (initialOptions.capabilities.subjectExportTenantWide) return ALL_ORGANIZATIONS_VALUE
    return initialOptions.organizations[0]?.id ?? ALL_ORGANIZATIONS_VALUE
  })

  const [fieldError, setFieldError] = React.useState<string | null>(null)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const [archiveEncrypted, setArchiveEncrypted] = React.useState(false)
  const [archivePassword, setArchivePassword] = React.useState('')
  const [archivePasswordConfirm, setArchivePasswordConfirm] = React.useState('')
  const [archivePasswordError, setArchivePasswordError] = React.useState<string | null>(null)
  const [archivePasswordConfirmError, setArchivePasswordConfirmError] = React.useState<string | null>(null)
  const [runningDryRun, setRunningDryRun] = React.useState(false)
  const [estimating, setEstimating] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)

  const [resolveResult, setResolveResult] = React.useState<SubjectResolveResponse | null>(null)
  const [selectedKeys, setSelectedKeys] = React.useState<Set<string>>(() => new Set())
  const [estimateResult, setEstimateResult] = React.useState<SubjectEstimateResponse | null>(null)
  const [resolvedSignature, setResolvedSignature] = React.useState<string | null>(null)
  const estimateSeqRef = React.useRef(0)

  React.useEffect(() => {
    if (tenantId === initialOptions.tenantId) {
      setTenantLoadError(false)
      return
    }
    let active = true
    setTenantLoadError(false)
    void apiCall<DataExitOptions>(
      `/api/data_exit/options?tenantId=${encodeURIComponent(tenantId)}`,
      undefined,
      { fallback: null },
    ).then((call) => {
      if (!active) return
      if (call.ok && call.result?.tenantId === tenantId) {
        setTargetOptions(call.result)
        setOrganizationValue(
          call.result.capabilities.subjectExportTenantWide
            ? ALL_ORGANIZATIONS_VALUE
            : call.result.organizations[0]?.id ?? ALL_ORGANIZATIONS_VALUE,
        )
      } else {
        setTenantLoadError(true)
      }
    })
    return () => {
      active = false
    }
  }, [initialOptions.tenantId, tenantId])

  const selectedKindMeta = React.useMemo(
    () => identifierKinds.find((entry) => entry.kind === identifierKind),
    [identifierKind, identifierKinds],
  )

  const resolvedOrganizationId =
    organizationValue === ALL_ORGANIZATIONS_VALUE ? null : organizationValue || null

  const currentSignature = JSON.stringify({
    tenantId: activeOptions.isSuperAdmin ? tenantId : undefined,
    organizationId: resolvedOrganizationId,
    identifierKind,
    identifierValue: identifierValue.trim(),
  })

  const stale = resolveResult !== null && resolvedSignature !== currentSignature

  const selectedSubjects = React.useMemo<ResolvedSubjectCandidate[]>(() => {
    if (!resolveResult) return []
    return resolveResult.subjects.filter((subject) => selectedKeys.has(subjectKey(subject)))
  }, [resolveResult, selectedKeys])

  const runEstimate = React.useCallback(
    async (
      subjectsToEstimate: ResolvedSubjectCandidate[],
      lookup: { kind: string; value: string },
      scope: { tenantId?: string; organizationId: string | null },
    ) => {
      const seq = ++estimateSeqRef.current
      if (subjectsToEstimate.length === 0) {
        setEstimateResult(null)
        setEstimating(false)
        return
      }
      setEstimating(true)
      try {
        const call = await apiCall<SubjectEstimateResponse>(
          '/api/data_exit/subjects/estimate',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
              organizationId: scope.organizationId,
              subjects: subjectsToEstimate.map((entry) => ({
                kind: entry.kind,
                id: entry.id,
                maskedLabel: entry.maskedLabel,
              })),
              identifiers: [lookup],
            }),
          },
          { fallback: null },
        )
        if (seq !== estimateSeqRef.current) return
        if (call.ok && call.result) {
          setEstimateResult(call.result)
        } else {
          setEstimateResult(null)
          setActionError(
            resolveApiErrorMessage(
              call.result,
              t('data_exit.errors.estimate_failed', 'The dry run failed. Try again later.'),
              t,
            ),
          )
        }
      } catch {
        if (seq === estimateSeqRef.current) {
          setEstimateResult(null)
          setActionError(t('data_exit.errors.estimate_failed', 'The dry run failed. Try again later.'))
        }
      } finally {
        if (seq === estimateSeqRef.current) setEstimating(false)
      }
    },
    [t],
  )

  const handleDryRun = React.useCallback(async () => {
    const validationError = validateIdentifierInput(identifierKind, selectedKindMeta?.normalize, identifierValue, t)
    setFieldError(validationError)
    if (validationError) return
    if (tenantLoadError) {
      setActionError(t('data_exit.subject.loadError', 'Could not load GDPR subject export options.'))
      return
    }

    const trimmedValue = identifierValue.trim()
    const scope = {
      tenantId: activeOptions.isSuperAdmin ? tenantId : undefined,
      organizationId: resolvedOrganizationId,
    }

    setActionError(null)
    setRunningDryRun(true)
    try {
      const resolveCall = await apiCall<SubjectResolveResponse>(
        '/api/data_exit/subjects/resolve',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
            organizationId: scope.organizationId,
            identifiers: [{ kind: identifierKind, value: trimmedValue }],
          }),
        },
        { fallback: null },
      )

      if (!resolveCall.ok || !resolveCall.result) {
        setResolveResult(null)
        setEstimateResult(null)
        setResolvedSignature(null)
        setActionError(
          resolveApiErrorMessage(
            resolveCall.result,
            t('data_exit.subject.errors.resolveFailed', 'Could not resolve matching people. Try again later.'),
            t,
          ),
        )
        return
      }

      const resolved = resolveCall.result
      const nextSelected = new Set(
        resolved.subjects.filter((subject) => subject.defaultSelected).map((subject) => subjectKey(subject)),
      )
      setResolveResult(resolved)
      setSelectedKeys(nextSelected)
      setResolvedSignature(currentSignature)

      const defaultSubjects = resolved.subjects.filter((subject) => nextSelected.has(subjectKey(subject)))
      await runEstimate(defaultSubjects, { kind: identifierKind, value: trimmedValue }, scope)
    } catch {
      setActionError(
        t('data_exit.subject.errors.resolveFailed', 'Could not resolve matching people. Try again later.'),
      )
    } finally {
      setRunningDryRun(false)
    }
  }, [
    activeOptions.isSuperAdmin,
    currentSignature,
    identifierKind,
    identifierValue,
    resolvedOrganizationId,
    runEstimate,
    selectedKindMeta?.normalize,
    t,
    tenantId,
    tenantLoadError,
  ])

  const handleToggleSubject = React.useCallback(
    (subject: ResolvedSubjectCandidate, checked: boolean) => {
      if (!resolveResult) return
      const key = subjectKey(subject)
      const next = new Set(selectedKeys)
      if (checked) next.add(key)
      else next.delete(key)
      setSelectedKeys(next)
      setActionError(null)
      const nextSubjects = resolveResult.subjects.filter((entry) => next.has(subjectKey(entry)))
      void runEstimate(
        nextSubjects,
        { kind: identifierKind, value: identifierValue.trim() },
        {
          tenantId: activeOptions.isSuperAdmin ? tenantId : undefined,
          organizationId: resolvedOrganizationId,
        },
      )
    },
    [
      activeOptions.isSuperAdmin,
      identifierKind,
      identifierValue,
      resolveResult,
      resolvedOrganizationId,
      runEstimate,
      selectedKeys,
      tenantId,
    ],
  )

  const exportContext = React.useMemo(
    () => ({ currentSignature, selectedSubjects }),
    [currentSignature, selectedSubjects],
  )
  const currentExportContext = React.useRef<typeof exportContext | null>(null)
  React.useLayoutEffect(() => {
    currentExportContext.current = exportContext
    return () => { currentExportContext.current = null }
  }, [exportContext])

  const handleExport = React.useCallback(async () => {
    if (selectedSubjects.length === 0 || stale) return
    const passwordValidation = validateArchivePasswordInputs({
      enabled: archiveEncrypted,
      password: archivePassword,
      confirmPassword: archivePasswordConfirm,
      t,
    })
    setArchivePasswordError(passwordValidation.passwordError)
    setArchivePasswordConfirmError(passwordValidation.confirmError)
    if (passwordValidation.passwordError || passwordValidation.confirmError) return

    const fallback = t('data_exit.form.submitFailed', 'Could not start the data exit.')
    let runId: string | undefined
    let completed = false
    const isCurrent = () => !completed && currentExportContext.current === exportContext
    setSubmitting(true)
    setActionError(null)
    try {
      await runMutation({
        context: { retryLastMutation },
        mutationPayload: {
          kind: 'subject',
          organizationId: resolvedOrganizationId,
          ...(activeOptions.isSuperAdmin ? { tenantId } : {}),
          subjectCount: selectedSubjects.length,
          identifierKinds: [identifierKind],
          includeFiles: true,
          archiveEncrypted,
        },
        isCurrent,
        headerMode: 'request-local',
        operation: async (requestHeaders) => {
          const headers = new Headers(requestHeaders)
          headers.set('content-type', 'application/json')
          const call = await apiCall<{ runId?: string }>(
            '/api/data_exit/runs',
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                kind: 'subject',
                ...(activeOptions.isSuperAdmin ? { tenantId } : {}),
                organizationId: resolvedOrganizationId,
                subjects: selectedSubjects.map(({ kind, id, maskedLabel }) => ({ kind, id, maskedLabel })),
                identifiers: [{ kind: identifierKind, value: identifierValue.trim() }],
                includeFiles: true,
                ...(archiveEncrypted ? { archivePassword } : {}),
              }),
            },
            { fallback: null, inheritScopedHeaders: false },
          )
          if (!call.ok || !call.result?.runId) throw new Error(resolveApiErrorMessage(call.result, fallback, t))
          runId = call.result.runId
        },
        onSuccess: () => {
          if (!runId || !isCurrent()) return
          completed = true
          setActionError(null)
          flash(t('data_exit.subject.flash.queued', 'GDPR subject export queued.'), 'success')
          router.push(`/backend/config/data-exit/${encodeURIComponent(runId)}`)
        },
      })
    } catch (error) {
      if (isCurrent()) setActionError(error instanceof Error && error.message ? error.message : fallback)
    } finally {
      setSubmitting(false)
    }
  }, [
    activeOptions.isSuperAdmin,
    archiveEncrypted,
    archivePassword,
    archivePasswordConfirm,
    exportContext,
    identifierKind,
    identifierValue,
    resolvedOrganizationId,
    retryLastMutation,
    router,
    runMutation,
    selectedSubjects,
    stale,
    t,
    tenantId,
  ])

  const anyCapped = Boolean(estimateResult?.classes.some((entry) => entry.capped))
  const emptyEstimate =
    estimateResult !== null &&
    estimateResult.totals.records === 0 &&
    estimateResult.totals.files === 0 &&
    !estimateResult.classes.some((entry) => entry.status === 'failed')
  const exportButtonLabel = formatExportPeopleLabel(selectedSubjects.length, locale, t)

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2">
        <div>
          <Button variant="ghost" size="sm" asChild className="-ml-2">
            <Link href="/backend/config/data-exit">
              <ArrowLeft className="mr-1.5 size-4" aria-hidden="true" />
              {t('data_exit.detail.back', 'Back to data exits')}
            </Link>
          </Button>
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">
          {t('data_exit.subject.title', 'GDPR subject export')}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t(
            'data_exit.subject.subtitle',
            'Export every record held for one person (data subject access request). Confirm matched people and review counts per module before queueing the archive.',
          )}
        </p>
      </div>

      <section
        className="rounded-lg border border-border bg-card p-6 space-y-5"
        aria-label={t('data_exit.subject.lookupSection', 'Identifier lookup')}
      >
        {activeOptions.isSuperAdmin && activeOptions.tenants.length > 1 ? (
          <FormField label={t('data_exit.form.tenant', 'Tenant')} className="max-w-sm">
            <Select value={tenantId} onValueChange={setTenantId}>
              <SelectTrigger aria-label={t('data_exit.form.tenant', 'Tenant')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {activeOptions.tenants.map((tenant) => (
                  <SelectItem key={tenant.id} value={tenant.id}>
                    {tenant.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
        ) : null}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
          <FormField
            label={t('data_exit.subject.identifier', 'Identifier')}
            className="md:col-span-3"
          >
            <Select
              value={identifierKind}
              onValueChange={(value) => {
                setIdentifierKind(value)
                setFieldError(null)
              }}
            >
              <SelectTrigger
                aria-label={t('data_exit.subject.identifier', 'Identifier')}
                data-testid="subject-identifier-kind"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {identifierKinds.map((entry) => (
                  <SelectItem key={entry.kind} value={entry.kind}>
                    {t(`data_exit.subject.identifierKinds.${entry.kind}`, entry.label)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>

          <FormField
            label={t('data_exit.subject.value', 'Value')}
            error={fieldError ?? undefined}
            className="md:col-span-5"
          >
            <Input
              value={identifierValue}
              placeholder={getValuePlaceholder(identifierKind, t)}
              aria-label={t('data_exit.subject.value', 'Value')}
              data-testid="subject-identifier-value"
              onChange={(event) => {
                setIdentifierValue(event.target.value)
                if (fieldError) setFieldError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleDryRun()
                }
              }}
            />
          </FormField>

          <FormField
            label={t('data_exit.form.organization', 'Organization')}
            className="md:col-span-4"
          >
            <Select value={organizationValue} onValueChange={setOrganizationValue}>
              <SelectTrigger
                aria-label={t('data_exit.form.organization', 'Organization')}
                data-testid="subject-organization-select"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {activeOptions.capabilities.subjectExportTenantWide ? (
                  <SelectItem value={ALL_ORGANIZATIONS_VALUE}>
                    {t('data_exit.subject.allOrganizations', 'All organizations')}
                  </SelectItem>
                ) : null}
                {activeOptions.organizations.map((org) => (
                  <SelectItem key={org.id} value={org.id}>
                    {org.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
        </div>

        <div className="rounded-md border border-border bg-muted/40 px-4 py-3 text-sm">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="space-y-0.5">
              <div className="font-medium text-foreground">
                {t('data_exit.subject.formatLabel', 'Format')}
              </div>
              <p className="text-muted-foreground">
                {t(
                  'data_exit.subject.formatNote',
                  'JSON, decrypted (the person’s own data), files included. Plain mode is required for a readable subject data copy.',
                )}
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleDryRun()}
            disabled={runningDryRun || identifierKinds.length === 0}
            data-testid="subject-dry-run-button"
          >
            {runningDryRun ? (
              <Spinner className="mr-2 size-4" />
            ) : (
              <Search className="mr-2 size-4" aria-hidden="true" />
            )}
            {t('data_exit.subject.dryRunButton', 'Dry run')}
          </Button>
          <span className="text-sm text-muted-foreground">
            {t(
              'data_exit.subject.dryRunHelp',
              'Finds matching people and counts records per module. Nothing is exported.',
            )}
          </span>
        </div>

        {actionError ? (
          <Alert status="error">
            <AlertDescription>{actionError}</AlertDescription>
          </Alert>
        ) : null}
      </section>

      {stale ? (
        <Alert status="information" size="sm">
          <AlertDescription>
            {t(
              'data_exit.subject.stale',
              'The lookup inputs changed since this dry run. Run dry run again for current matches and counts.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      {resolveResult?.lookupFailures?.length ? (
        <Alert status="warning" data-testid="subject-lookup-incomplete">
          <AlertTitle>{t('data_exit.subject.lookupIncompleteTitle', 'Subject lookup incomplete')}</AlertTitle>
          <AlertDescription>
            {t(
              'data_exit.subject.lookupIncompleteBody',
              'Some modules could not complete the lookup. Run the dry run again to check for additional matches.',
            )}
          </AlertDescription>
        </Alert>
      ) : resolveResult?.scanIncomplete ? (
        <Alert status="warning" data-testid="subject-scan-incomplete">
          <AlertTitle>
            {t('data_exit.subject.scanIncompleteTitle', 'Encrypted field scan incomplete')}
          </AlertTitle>
          <AlertDescription>
            {t(
              'data_exit.subject.scanIncompleteBody',
              'The bounded 30-second decrypting scan finished early or encountered unreadable encrypted values. Matches below may be partial; use the CLI for very large tenants.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      {resolveResult && !resolveResult.scanIncomplete && resolveResult.subjects.length === 0 ? (
        <section
          className="rounded-lg border border-dashed border-border bg-card p-8 text-center space-y-2"
          data-testid="subject-empty-state"
        >
          <h2 className="text-base font-medium text-foreground">
            {t('data_exit.subject.emptyTitle', 'No enabled module holds data for this identifier')}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t(
              'data_exit.subject.emptyDescription',
              'This lookup was recorded in the action log (without storing the identifier value) so you can document the negative subject access response.',
            )}
          </p>
        </section>
      ) : null}

      {resolveResult && resolveResult.subjects.length > 0 ? (
        <section className="rounded-lg border border-border bg-card p-6 space-y-6">
          <div className="space-y-3" data-testid="subject-matched-people">
            <h2 className="text-base font-semibold text-foreground">
              {t('data_exit.subject.matchedTitle', 'Matched people — confirm before exporting')}
            </h2>
            <div className="overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-16">{t('data_exit.subject.columns.include', 'Include')}</TableHead>
                    <TableHead>{t('data_exit.subject.columns.kind', 'Kind')}</TableHead>
                    <TableHead>{t('data_exit.subject.columns.display', 'Display (masked)')}</TableHead>
                    <TableHead>{t('data_exit.subject.columns.matchedBy', 'Matched by')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {resolveResult.subjects.map((subject) => {
                    const key = subjectKey(subject)
                    const checked = selectedKeys.has(key)
                    const matchLabels = subject.matchedBy
                      .map((entry) => `${entry.kind} (${entry.moduleId})`)
                      .join(', ')
                    return (
                      <TableRow key={key} data-testid={`subject-row-${subject.kind}`}>
                        <TableCell>
                          <Checkbox
                            checked={checked}
                            aria-label={t('data_exit.subject.selectSubjectAria', 'Include {kind} {label}', {
                              kind: subject.kind,
                              label: subject.maskedLabel,
                            })}
                            onCheckedChange={(value) => handleToggleSubject(subject, value === true)}
                          />
                        </TableCell>
                        <TableCell>
                          <code className="rounded bg-muted px-1.5 py-0.5 text-xs font-mono">
                            {subject.kind}
                          </code>
                        </TableCell>
                        <TableCell className="font-medium">{subject.maskedLabel}</TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          <div className="flex flex-wrap items-center gap-2">
                            <span>{matchLabels}</span>
                            {!subject.defaultSelected ? (
                              <Badge variant="outline">
                                {t(
                                  'data_exit.subject.uncheckedByDefault',
                                  'Unchecked by default — secondary staff match',
                                )}
                              </Badge>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
            {selectedSubjects.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t(
                  'data_exit.subject.selectOneHint',
                  'Select at least one person above to preview per-module counts and queue the export.',
                )}
              </p>
            ) : null}
          </div>

          {selectedSubjects.length > 0 ? (
            <div className="space-y-3" data-testid="subject-dry-run-table">
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">
                  {t('data_exit.subject.dryRunTitle', 'Dry run per module')}
                </h2>
                {estimating ? <Spinner className="size-4" /> : null}
              </div>

              {estimateResult ? (
                <div className="overflow-x-auto rounded-md border border-border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('data_exit.form.dryRun.module', 'Module')}</TableHead>
                        <TableHead>{t('data_exit.subject.columns.sections', 'Sections')}</TableHead>
                        <TableHead className="text-right">{t('data_exit.form.dryRun.records', 'Records')}</TableHead>
                        <TableHead className="text-right">{t('data_exit.form.dryRun.files', 'Files')}</TableHead>
                        <TableHead>{t('data_exit.subject.columns.note', 'Note')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {estimateResult.classes.map((entry) => {
                        const sectionText =
                          entry.sections.length > 0
                            ? entry.sections.map((section) => section.key).join(', ')
                            : '—'
                        const note =
                          entry.status === 'failed'
                            ? t('data_exit.subject.notes.failed', 'Failed to estimate')
                            : entry.capped
                              ? t('data_exit.subject.notes.capped', 'Counted by full read (capped at 10,000)')
                              : entry.method === 'full_read'
                                ? t('data_exit.subject.notes.fullRead', 'Counted by full read')
                                : '—'
                        return (
                          <TableRow key={entry.classId} data-testid={`subject-estimate-${entry.classId}`}>
                            <TableCell className="font-medium">{entry.moduleId}</TableCell>
                            <TableCell className="text-muted-foreground">{sectionText}</TableCell>
                            <TableCell className="text-right tabular-nums">
                              {entry.capped ? '≥ ' : ''}
                              {formatNumber(entry.records)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">{formatNumber(entry.files)}</TableCell>
                            <TableCell className="text-sm text-muted-foreground">{note}</TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                    <TableFooter>
                      <TableRow>
                        <TableCell colSpan={2} className="font-semibold">
                          {t('data_exit.subject.total', 'Total')}
                        </TableCell>
                        <TableCell
                          className="text-right font-semibold tabular-nums"
                          data-testid="subject-estimate-total-records"
                        >
                          {anyCapped ? '≥ ' : ''}
                          {formatNumber(estimateResult.totals.records)}
                        </TableCell>
                        <TableCell
                          className="text-right font-semibold tabular-nums"
                          data-testid="subject-estimate-total-files"
                        >
                          {formatNumber(estimateResult.totals.files)}
                        </TableCell>
                        <TableCell />
                      </TableRow>
                    </TableFooter>
                  </Table>
                </div>
              ) : null}

              {estimateResult && estimateResult.notCovered.length > 0 ? (
                <div
                  className="rounded-md border border-dashed border-border bg-muted/30 px-4 py-3 text-sm text-muted-foreground"
                  data-testid="subject-not-covered"
                >
                  <span className="font-medium text-foreground">
                    {t('data_exit.subject.notCoveredPrefix', 'Modules without a subject exporter (not included):')}{' '}
                  </span>
                  <span>{estimateResult.notCovered.map((entry) => entry.moduleId).join(', ')}</span>
                </div>
              ) : null}
            </div>
          ) : null}

          <ArchivePasswordFields
            enabled={archiveEncrypted}
            password={archivePassword}
            confirmPassword={archivePasswordConfirm}
            passwordError={archivePasswordError}
            confirmError={archivePasswordConfirmError}
            disabled={submitting}
            onEnabledChange={(next) => {
              setArchiveEncrypted(next)
              setArchivePasswordError(null)
              setArchivePasswordConfirmError(null)
            }}
            onPasswordChange={(next) => {
              setArchivePassword(next)
              if (archivePasswordError) setArchivePasswordError(null)
            }}
            onConfirmPasswordChange={(next) => {
              setArchivePasswordConfirm(next)
              if (archivePasswordConfirmError) setArchivePasswordConfirmError(null)
            }}
          />

          <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-border">
            <Button
              type="button"
              onClick={() => void handleExport()}
              disabled={selectedSubjects.length === 0 || submitting || estimating || stale || emptyEstimate}
              data-testid="subject-export-button"
            >
              {submitting ? <Spinner className="mr-2 size-4" /> : null}
              {exportButtonLabel}
            </Button>
            <span className="text-sm text-muted-foreground">
              {t(
                'data_exit.subject.exportHelp',
                'Queued in the background; the archive appears in Data exit.',
              )}
            </span>
          </div>
        </section>
      ) : null}
    </div>
  )
}
