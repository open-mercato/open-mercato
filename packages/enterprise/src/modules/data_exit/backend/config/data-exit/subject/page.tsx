'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Eraser, Search, ShieldCheck, Trash2, UserCheck } from 'lucide-react'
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
import { SubjectErasureConfirmDialog } from '../../../../components/SubjectErasureConfirmDialog'
import { SubjectErasurePreviewPanel } from '../../../../components/SubjectErasurePreviewPanel'
import { formatNumber } from '../../../../components/format'
import type {
  DataExitOptions,
  ResolvedSubjectCandidate,
  SubjectErasurePreviewResponse,
  SubjectEstimateResponse,
  SubjectIdentifierKindItem,
  SubjectResolveResponse,
} from '../../../../components/types'

const ALL_ORGANIZATIONS_VALUE = '__all__'
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_PATTERN = /^[+\d][\d\s().-]{5,}$/
const TICKET_REF_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

type SubjectActionMode = 'export' | 'anonymize' | 'hard_delete'
type HardDeletePolicyUi = 'strict' | 'fallback_anonymize'
type ErasureReasonCodeUi =
  | 'dsr_art17_request'
  | 'retention_review'
  | 'account_closure'
  | 'duplicate_cleanup'
  | 'other'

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

  const canExport = Boolean(activeOptions.capabilities.subjectExport)
  const canAnonymize = Boolean(activeOptions.capabilities.subjectAnonymize)
  const canHardDelete = Boolean(activeOptions.capabilities.subjectDelete)

  const [actionMode, setActionMode] = React.useState<SubjectActionMode>(() => {
    if (initialOptions.capabilities.subjectExport) return 'export'
    if (initialOptions.capabilities.subjectAnonymize) return 'anonymize'
    if (initialOptions.capabilities.subjectDelete) return 'hard_delete'
    return 'export'
  })
  const [hardDeletePolicy, setHardDeletePolicy] = React.useState<HardDeletePolicyUi>('strict')
  const [reasonCode, setReasonCode] = React.useState<ErasureReasonCodeUi>('dsr_art17_request')
  const [ticketRef, setTicketRef] = React.useState('')
  const [ticketRefError, setTicketRefError] = React.useState<string | null>(null)

  const canTenantWideForMode =
    actionMode === 'export'
      ? Boolean(activeOptions.capabilities.subjectExportTenantWide)
      : actionMode === 'anonymize'
        ? Boolean(activeOptions.capabilities.subjectAnonymizeTenantWide)
        : Boolean(activeOptions.capabilities.subjectDeleteTenantWide)

  const [organizationValue, setOrganizationValue] = React.useState<string>(() => {
    if (
      initialOptions.capabilities.subjectExportTenantWide ||
      initialOptions.capabilities.subjectAnonymizeTenantWide ||
      initialOptions.capabilities.subjectDeleteTenantWide
    ) {
      return ALL_ORGANIZATIONS_VALUE
    }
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
  const [confirmDialogOpen, setConfirmDialogOpen] = React.useState(false)

  const [resolveResult, setResolveResult] = React.useState<SubjectResolveResponse | null>(null)
  const [selectedKeys, setSelectedKeys] = React.useState<Set<string>>(() => new Set())
  const [estimateResult, setEstimateResult] = React.useState<SubjectEstimateResponse | null>(null)
  const [erasurePreview, setErasurePreview] = React.useState<SubjectErasurePreviewResponse | null>(null)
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

  const runErasurePreview = React.useCallback(
    async (
      subjectsToPreview: ResolvedSubjectCandidate[],
      lookup: { kind: string; value: string },
      scope: { tenantId?: string; organizationId: string | null },
      modeOverride?: 'anonymize' | 'hard_delete',
      policyOverride?: HardDeletePolicyUi,
    ) => {
      const seq = ++estimateSeqRef.current
      if (subjectsToPreview.length === 0) {
        setErasurePreview(null)
        setEstimating(false)
        return
      }
      const mode = modeOverride ?? (actionMode === 'hard_delete' ? 'hard_delete' : 'anonymize')
      const policy = policyOverride ?? hardDeletePolicy
      setEstimating(true)
      try {
        const call = await apiCall<SubjectErasurePreviewResponse>(
          '/api/data_exit/subjects/erasure/preview',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
              organizationId: scope.organizationId,
              mode,
              hardDeletePolicy: policy,
              target: {
                subjects: subjectsToPreview.map((entry) => ({
                  kind: entry.kind,
                  id: entry.id,
                  maskedLabel: entry.maskedLabel,
                })),
                verifiedIdentifiers: [lookup],
              },
            }),
          },
          { fallback: null },
        )
        if (seq !== estimateSeqRef.current) return
        if (call.ok && call.result) {
          setErasurePreview(call.result)
        } else {
          setErasurePreview(null)
          setActionError(
            resolveApiErrorMessage(
              call.result,
              t('data_exit.erasure.previewFailed', 'Could not preview erasure impact. Try again later.'),
              t,
            ),
          )
        }
      } catch {
        if (seq === estimateSeqRef.current) {
          setErasurePreview(null)
          setActionError(t('data_exit.erasure.previewFailed', 'Could not preview erasure impact. Try again later.'))
        }
      } finally {
        if (seq === estimateSeqRef.current) setEstimating(false)
      }
    },
    [actionMode, hardDeletePolicy, t],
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
            ...(actionMode !== 'export' ? { intent: actionMode } : {}),
            identifiers: [{ kind: identifierKind, value: trimmedValue }],
          }),
        },
        { fallback: null },
      )

      if (!resolveCall.ok || !resolveCall.result) {
        setResolveResult(null)
        setEstimateResult(null)
        setErasurePreview(null)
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
      if (actionMode === 'export') {
        setErasurePreview(null)
        await runEstimate(defaultSubjects, { kind: identifierKind, value: trimmedValue }, scope)
      } else {
        setEstimateResult(null)
        await runErasurePreview(defaultSubjects, { kind: identifierKind, value: trimmedValue }, scope)
      }
    } catch {
      setActionError(
        t('data_exit.subject.errors.resolveFailed', 'Could not resolve matching people. Try again later.'),
      )
    } finally {
      setRunningDryRun(false)
    }
  }, [
    actionMode,
    activeOptions.isSuperAdmin,
    currentSignature,
    identifierKind,
    identifierValue,
    resolvedOrganizationId,
    runErasurePreview,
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
      const scope = {
        tenantId: activeOptions.isSuperAdmin ? tenantId : undefined,
        organizationId: resolvedOrganizationId,
      }
      if (actionMode === 'export') {
        void runEstimate(nextSubjects, { kind: identifierKind, value: identifierValue.trim() }, scope)
      } else {
        void runErasurePreview(nextSubjects, { kind: identifierKind, value: identifierValue.trim() }, scope)
      }
    },
    [
      actionMode,
      activeOptions.isSuperAdmin,
      identifierKind,
      identifierValue,
      resolveResult,
      resolvedOrganizationId,
      runErasurePreview,
      runEstimate,
      selectedKeys,
      tenantId,
    ],
  )

  const handleActionModeChange = React.useCallback(
    (nextMode: SubjectActionMode) => {
      setActionMode(nextMode)
      setActionError(null)
      if (resolveResult && selectedSubjects.length > 0 && !stale) {
        const scope = {
          tenantId: activeOptions.isSuperAdmin ? tenantId : undefined,
          organizationId: resolvedOrganizationId,
        }
        const lookup = { kind: identifierKind, value: identifierValue.trim() }
        if (nextMode === 'export') {
          setErasurePreview(null)
          void runEstimate(selectedSubjects, lookup, scope)
        } else {
          setEstimateResult(null)
          void runErasurePreview(selectedSubjects, lookup, scope, nextMode, hardDeletePolicy)
        }
      }
    },
    [
      activeOptions.isSuperAdmin,
      hardDeletePolicy,
      identifierKind,
      identifierValue,
      resolveResult,
      resolvedOrganizationId,
      runErasurePreview,
      runEstimate,
      selectedSubjects,
      stale,
      tenantId,
    ],
  )

  const handlePolicyChange = React.useCallback(
    (nextPolicy: HardDeletePolicyUi) => {
      setHardDeletePolicy(nextPolicy)
      setActionError(null)
      if (actionMode === 'hard_delete' && resolveResult && selectedSubjects.length > 0 && !stale) {
        void runErasurePreview(
          selectedSubjects,
          { kind: identifierKind, value: identifierValue.trim() },
          {
            tenantId: activeOptions.isSuperAdmin ? tenantId : undefined,
            organizationId: resolvedOrganizationId,
          },
          'hard_delete',
          nextPolicy,
        )
      }
    },
    [
      actionMode,
      activeOptions.isSuperAdmin,
      identifierKind,
      identifierValue,
      resolveResult,
      resolvedOrganizationId,
      runErasurePreview,
      selectedSubjects,
      stale,
      tenantId,
    ],
  )

  const handleSubmitErasure = React.useCallback(
    async (confirmationText: string) => {
      if (!erasurePreview || selectedSubjects.length === 0 || stale) return
      const trimmedTicket = ticketRef.trim()
      if (trimmedTicket && !TICKET_REF_PATTERN.test(trimmedTicket)) {
        setTicketRefError(
          t('data_exit.erasure.errors.invalidTicketRef', 'Use 1–64 letters, numbers, dots, underscores, or dashes.'),
        )
        setConfirmDialogOpen(false)
        return
      }

      const fallback = t('data_exit.erasure.submitFailed', 'Could not submit the GDPR erasure request.')
      let runId: string | undefined
      let runStatus: string | undefined
      setSubmitting(true)
      setActionError(null)
      try {
        await runMutation({
          context: { retryLastMutation },
          mutationPayload: {
            kind: erasurePreview.mode === 'hard_delete' ? 'subject_delete' : 'subject_anonymize',
            mode: erasurePreview.mode,
            hardDeletePolicy: erasurePreview.hardDeletePolicy,
            organizationId: resolvedOrganizationId,
            ...(activeOptions.isSuperAdmin ? { tenantId } : {}),
            subjectCount: selectedSubjects.length,
            identifierKinds: [identifierKind],
            reasonCode,
          },
          headerMode: 'request-local',
          operation: async (requestHeaders) => {
            const headers = new Headers(requestHeaders)
            headers.set('content-type', 'application/json')
            const call = await apiCall<{ runId?: string; status?: string }>(
              '/api/data_exit/subjects/erasure',
              {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  ...(activeOptions.isSuperAdmin ? { tenantId } : {}),
                  organizationId: resolvedOrganizationId,
                  mode: erasurePreview.mode,
                  hardDeletePolicy: erasurePreview.hardDeletePolicy,
                  target: {
                    subjects: selectedSubjects.map(({ kind, id, maskedLabel }) => ({ kind, id, maskedLabel })),
                    verifiedIdentifiers: [{ kind: identifierKind, value: identifierValue.trim() }],
                  },
                  planHash: erasurePreview.planHash,
                  confirmationText,
                  reasonCode,
                  ...(trimmedTicket ? { ticketRef: trimmedTicket } : {}),
                }),
              },
              { fallback: null, inheritScopedHeaders: false },
            )
            if (!call.ok || !call.result?.runId) throw new Error(resolveApiErrorMessage(call.result, fallback, t))
            runId = call.result.runId
            runStatus = call.result.status
          },
          onSuccess: () => {
            if (!runId) return
            setConfirmDialogOpen(false)
            flash(
              runStatus === 'pending_approval'
                ? t('data_exit.erasure.flash.pendingApproval', 'GDPR erasure submitted for two-person approval.')
                : t('data_exit.erasure.flash.queued', 'GDPR erasure queued.'),
              'success',
            )
            router.push(`/backend/config/data-exit/${encodeURIComponent(runId)}`)
          },
        })
      } catch (error) {
        setConfirmDialogOpen(false)
        setActionError(error instanceof Error && error.message ? error.message : fallback)
      } finally {
        setSubmitting(false)
      }
    },
    [
      activeOptions.isSuperAdmin,
      erasurePreview,
      identifierKind,
      identifierValue,
      reasonCode,
      resolvedOrganizationId,
      retryLastMutation,
      router,
      runMutation,
      selectedSubjects,
      stale,
      t,
      tenantId,
      ticketRef,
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

  const showActionTabs = canAnonymize || canHardDelete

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
          {showActionTabs
            ? t('data_exit.subject.requestsTitle', 'GDPR subject requests')
            : t('data_exit.subject.title', 'GDPR subject export')}
        </h1>
        <p className="text-sm text-muted-foreground">
          {actionMode === 'export'
            ? t(
                'data_exit.subject.subtitle',
                'Export every record held for one person (data subject access request). Confirm matched people and review counts per module before queueing the archive.',
              )
            : t(
                'data_exit.erasure.subtitle',
                'Resolve matching subjects, review the three-stage impact preview, and execute irreversible GDPR Art. 17 anonymization or permanent deletion.',
              )}
        </p>
      </div>

      {showActionTabs ? (
        <div
          role="tablist"
          aria-label={t('data_exit.erasure.modeTabsLabel', 'GDPR subject action mode')}
          className="inline-flex flex-wrap gap-1 rounded-lg border border-border bg-muted/40 p-1"
          data-testid="subject-mode-tabs"
        >
          {canExport ? (
            <Button
              type="button"
              role="tab"
              aria-selected={actionMode === 'export'}
              size="sm"
              variant={actionMode === 'export' ? 'default' : 'ghost'}
              onClick={() => handleActionModeChange('export')}
              data-testid="subject-mode-export"
            >
              <UserCheck className="mr-1.5 size-4" aria-hidden="true" />
              {t('data_exit.erasure.modes.export', 'Export (Art. 15 / 20)')}
            </Button>
          ) : null}
          {canAnonymize ? (
            <Button
              type="button"
              role="tab"
              aria-selected={actionMode === 'anonymize'}
              size="sm"
              variant={actionMode === 'anonymize' ? 'default' : 'ghost'}
              onClick={() => handleActionModeChange('anonymize')}
              data-testid="subject-mode-anonymize"
            >
              <Eraser className="mr-1.5 size-4" aria-hidden="true" />
              {t('data_exit.erasure.modes.anonymize', 'Anonymize (Art. 17)')}
            </Button>
          ) : null}
          {canHardDelete ? (
            <Button
              type="button"
              role="tab"
              aria-selected={actionMode === 'hard_delete'}
              size="sm"
              variant={actionMode === 'hard_delete' ? 'destructive-solid' : 'ghost'}
              onClick={() => handleActionModeChange('hard_delete')}
              data-testid="subject-mode-hard_delete"
            >
              <Trash2 className="mr-1.5 size-4" aria-hidden="true" />
              {t('data_exit.erasure.modes.hard_delete', 'Permanent Delete (Art. 17)')}
            </Button>
          ) : null}
        </div>
      ) : null}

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
                {canTenantWideForMode ? (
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

        {actionMode === 'export' ? (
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
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-12" data-testid="erasure-options-fields">
            {actionMode === 'hard_delete' ? (
              <FormField
                label={t('data_exit.erasure.policyLabel', 'Hard-delete policy')}
                className="md:col-span-4"
              >
                <Select
                  value={hardDeletePolicy}
                  onValueChange={(value) => handlePolicyChange(value as HardDeletePolicyUi)}
                >
                  <SelectTrigger
                    aria-label={t('data_exit.erasure.policyLabel', 'Hard-delete policy')}
                    data-testid="erasure-policy-select"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="strict">
                      {t('data_exit.erasure.policies.strict', 'Strict (fail-closed)')}
                    </SelectItem>
                    {canAnonymize ? (
                      <SelectItem value="fallback_anonymize">
                        {t('data_exit.erasure.policies.fallback_anonymize', 'Fallback to anonymize for retained records')}
                      </SelectItem>
                    ) : null}
                  </SelectContent>
                </Select>
              </FormField>
            ) : null}

            <FormField
              label={t('data_exit.erasure.reasonLabel', 'Reason')}
              className={actionMode === 'hard_delete' ? 'md:col-span-4' : 'md:col-span-6'}
            >
              <Select
                value={reasonCode}
                onValueChange={(value) => setReasonCode(value as ErasureReasonCodeUi)}
              >
                <SelectTrigger
                  aria-label={t('data_exit.erasure.reasonLabel', 'Reason')}
                  data-testid="erasure-reason-select"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="dsr_art17_request">
                    {t('data_exit.erasure.reasons.dsr_art17_request', 'GDPR Art. 17 erasure request')}
                  </SelectItem>
                  <SelectItem value="retention_review">
                    {t('data_exit.erasure.reasons.retention_review', 'Retention review')}
                  </SelectItem>
                  <SelectItem value="account_closure">
                    {t('data_exit.erasure.reasons.account_closure', 'Account closure')}
                  </SelectItem>
                  <SelectItem value="duplicate_cleanup">
                    {t('data_exit.erasure.reasons.duplicate_cleanup', 'Duplicate cleanup')}
                  </SelectItem>
                  <SelectItem value="other">
                    {t('data_exit.erasure.reasons.other', 'Other')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </FormField>

            <FormField
              label={t('data_exit.erasure.ticketRefLabel', 'Ticket reference (optional)')}
              error={ticketRefError ?? undefined}
              className={actionMode === 'hard_delete' ? 'md:col-span-4' : 'md:col-span-6'}
            >
              <Input
                value={ticketRef}
                placeholder="DSR-2026-001"
                aria-label={t('data_exit.erasure.ticketRefLabel', 'Ticket reference (optional)')}
                data-testid="erasure-ticket-ref-input"
                onChange={(event) => {
                  setTicketRef(event.target.value)
                  if (ticketRefError) setTicketRefError(null)
                }}
              />
            </FormField>
          </div>
        )}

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
            {actionMode === 'export'
              ? t(
                  'data_exit.subject.dryRunHelp',
                  'Finds matching people and counts records per module. Nothing is exported.',
                )
              : t(
                  'data_exit.erasure.dryRunHelp',
                  'Finds matching subjects and previews three-stage erasure impact. Nothing is modified.',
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
              {actionMode === 'export'
                ? t('data_exit.subject.matchedTitle', 'Matched people — confirm before exporting')
                : t('data_exit.erasure.matchedTitle', 'Matched subjects — confirm selection')}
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

          {selectedSubjects.length > 0 && actionMode === 'export' ? (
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

          {actionMode === 'export' ? (
            <>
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
            </>
          ) : (
            <div className="space-y-4">
              {estimating ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner className="size-4" />
                  {t('data_exit.erasure.previewing', 'Computing three-stage erasure impact…')}
                </div>
              ) : null}

              {erasurePreview && selectedSubjects.length > 0 ? (
                <SubjectErasurePreviewPanel
                  preview={erasurePreview}
                  canSwitchToAnonymize={canAnonymize}
                  canUseFallbackPolicy={canAnonymize && canHardDelete}
                  onSwitchToAnonymize={() => handleActionModeChange('anonymize')}
                  onUseFallbackPolicy={() => handlePolicyChange('fallback_anonymize')}
                />
              ) : null}

              <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-border">
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => setConfirmDialogOpen(true)}
                  disabled={
                    selectedSubjects.length === 0 ||
                    !erasurePreview?.canApply ||
                    submitting ||
                    estimating ||
                    stale
                  }
                  data-testid="subject-erasure-confirm-trigger"
                >
                  {actionMode === 'hard_delete'
                    ? t('data_exit.erasure.actions.reviewHardDelete', 'Review & permanently delete')
                    : t('data_exit.erasure.actions.reviewAnonymize', 'Review & anonymize')}
                </Button>
                <span className="text-sm text-muted-foreground">
                  {activeOptions.requireTwoPersonErasureApproval
                    ? t(
                        'data_exit.erasure.approvalRequiredHint',
                        'Two-person approval is enabled: submission creates a pending approval request for a second administrator.',
                      )
                    : t(
                        'data_exit.erasure.directSubmitHint',
                        'Typed confirmation is required before queueing the irreversible erasure run.',
                      )}
                </span>
              </div>

              {erasurePreview ? (
                <SubjectErasureConfirmDialog
                  open={confirmDialogOpen}
                  onOpenChange={setConfirmDialogOpen}
                  preview={erasurePreview}
                  maskedLabels={selectedSubjects.map((s) => s.maskedLabel)}
                  requiresApproval={Boolean(activeOptions.requireTwoPersonErasureApproval)}
                  submitting={submitting}
                  onConfirm={handleSubmitErasure}
                />
              ) : null}
            </div>
          )}
        </section>
      ) : null}
    </div>
  )
}
